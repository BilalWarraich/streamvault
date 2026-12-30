// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {StreamSVG} from "./StreamSVG.sol";

/// @title StreamVault
/// @notice Linear ERC-20 payment streams with an optional cliff. Every stream is
///         an ERC-721 token: whoever holds the NFT is the recipient, so the right
///         to future payments can be transferred, sold or used as collateral.
/// @dev Design notes
///      - Accounting is per stream (`deposited`, `withdrawn`); the contract never
///        relies on its own token balance, so donations cannot break invariants.
///      - Fee-on-transfer and rebasing-down tokens are rejected at deposit time by
///        comparing balances before and after the transfer.
///      - Every state-changing entry point is `nonReentrant` and follows
///        checks-effects-interactions, so a malicious token cannot re-enter.
///      - There is no owner, no admin, no pause and no upgrade path. Nobody but the
///        sender (refund on cancel) and the NFT holder (withdraw) can move funds.
contract StreamVault is ERC721, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @dev Packed into three storage slots.
    struct Stream {
        // slot 0
        address sender;
        uint40 startTime;
        uint40 cliffTime;
        // slot 1
        uint40 endTime;
        bool cancelable;
        bool canceled;
        IERC20 token;
        // slot 2
        uint128 deposited;
        uint128 withdrawn;
    }

    struct CreateParams {
        address recipient;
        IERC20 token;
        uint128 amount;
        uint40 startTime;
        uint40 cliffTime;
        uint40 endTime;
        bool cancelable;
    }

    /// @notice Id of the next stream. Ids start at 1 so that 0 can mean "none".
    uint256 public nextStreamId = 1;

    mapping(uint256 streamId => Stream) private _streams;

    event StreamCreated(
        uint256 indexed streamId,
        address indexed sender,
        address indexed recipient,
        address token,
        uint128 amount,
        uint40 startTime,
        uint40 cliffTime,
        uint40 endTime,
        bool cancelable
    );
    event Withdrawn(uint256 indexed streamId, address indexed to, uint128 amount);
    event Canceled(uint256 indexed streamId, uint128 senderRefund, uint128 recipientAmount);
    event CancelabilityRenounced(uint256 indexed streamId);

    error ZeroRecipient();
    error ZeroAmount();
    error InvalidSchedule();
    error StreamAlreadyEnded();
    error FeeOnTransferToken(uint256 expected, uint256 received);
    error StreamNotFound(uint256 streamId);
    error NotSender(uint256 streamId, address caller);
    error NotRecipientOrApproved(uint256 streamId, address caller);
    error NotCancelable(uint256 streamId);
    error AlreadySettled(uint256 streamId);
    error AmountExceedsWithdrawable(uint256 streamId, uint128 requested, uint128 withdrawable);
    error StreamNotDepleted(uint256 streamId);

    constructor() ERC721("StreamVault Stream", "SVS") {}

    // ---------------------------------------------------------------------
    // Create
    // ---------------------------------------------------------------------

    /// @notice Lock `p.amount` of `p.token` and stream it to `p.recipient`.
    /// @dev The caller must have approved this contract for `p.amount`.
    function create(CreateParams calldata p) external nonReentrant returns (uint256 streamId) {
        streamId = _create(p);
    }

    /// @notice Create several streams in one transaction (payroll, vesting grants).
    function createBatch(CreateParams[] calldata ps) external nonReentrant returns (uint256[] memory ids) {
        ids = new uint256[](ps.length);
        for (uint256 i = 0; i < ps.length; ++i) {
            ids[i] = _create(ps[i]);
        }
    }

    /// @notice Same as `create`, but approves via an EIP-2612 signature first.
    /// @dev The permit call is wrapped in try/catch. Permit signatures are public
    ///      once in the mempool, so anyone can front-run and consume them; a plain
    ///      call would then revert and grief the user. If the permit fails we fall
    ///      through and let the transfer itself prove whether allowance exists.
    function createWithPermit(CreateParams calldata p, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
        nonReentrant
        returns (uint256 streamId)
    {
        try IERC20Permit(address(p.token)).permit(msg.sender, address(this), p.amount, deadline, v, r, s) {} catch {}
        streamId = _create(p);
    }

    function _create(CreateParams calldata p) private returns (uint256 streamId) {
        if (p.recipient == address(0)) revert ZeroRecipient();
        if (p.amount == 0) revert ZeroAmount();
        if (!(p.startTime <= p.cliffTime && p.cliffTime <= p.endTime && p.startTime < p.endTime)) {
            revert InvalidSchedule();
        }
        if (p.endTime <= block.timestamp) revert StreamAlreadyEnded();

        // Effects before interactions: reserve the id and record the stream.
        streamId = nextStreamId++;
        _streams[streamId] = Stream({
            sender: msg.sender,
            startTime: p.startTime,
            cliffTime: p.cliffTime,
            endTime: p.endTime,
            cancelable: p.cancelable,
            canceled: false,
            token: p.token,
            deposited: p.amount,
            withdrawn: 0
        });
        // `_mint`, not `_safeMint`: a recipient contract must not be able to block
        // (or re-enter) stream creation from its onERC721Received hook.
        _mint(p.recipient, streamId);

        uint256 before = p.token.balanceOf(address(this));
        p.token.safeTransferFrom(msg.sender, address(this), p.amount);
        uint256 received = p.token.balanceOf(address(this)) - before;
        if (received != p.amount) revert FeeOnTransferToken(p.amount, received);

        emit StreamCreated(
            streamId,
            msg.sender,
            p.recipient,
            address(p.token),
            p.amount,
            p.startTime,
            p.cliffTime,
            p.endTime,
            p.cancelable
        );
    }

    // ---------------------------------------------------------------------
    // Withdraw
    // ---------------------------------------------------------------------

    /// @notice Withdraw `amount` of the streamed balance to `to`.
    /// @dev Anyone may trigger a withdrawal *to the current NFT holder* (so a
    ///      keeper or the sender can push funds out). Sending to any other address
    ///      requires being the holder or an approved operator.
    function withdraw(uint256 streamId, address to, uint128 amount) public nonReentrant {
        _checkWithdrawAuth(streamId, to);
        if (amount == 0) revert ZeroAmount();

        Stream storage s = _streams[streamId];
        uint128 available = _streamedAmount(s) - s.withdrawn;
        if (amount > available) revert AmountExceedsWithdrawable(streamId, amount, available);
        _payOut(streamId, s, to, amount);
    }

    /// @notice Withdraw everything that has streamed so far.
    function withdrawMax(uint256 streamId, address to) external returns (uint128 amount) {
        amount = withdrawableAmountOf(streamId);
        withdraw(streamId, to, amount);
    }

    /// @notice Withdraw everything available from several streams to one address,
    ///         for a holder with many streams (a payroll recipient, a fund).
    /// @dev Same authorization as `withdraw`, checked per stream: anyone may push
    ///      to `to` if `to` holds every stream; otherwise the caller must hold or
    ///      be approved for each one. Streams with nothing available are skipped
    ///      rather than reverting, so a keeper can sweep a list blindly. Duplicate
    ///      ids are harmless: the second visit finds nothing left.
    function withdrawMultiple(uint256[] calldata streamIds, address to)
        external
        nonReentrant
        returns (uint128[] memory amounts)
    {
        amounts = new uint128[](streamIds.length);
        for (uint256 i = 0; i < streamIds.length; ++i) {
            uint256 id = streamIds[i];
            _checkWithdrawAuth(id, to);
            Stream storage s = _streams[id];
            uint128 available = _streamedAmount(s) - s.withdrawn;
            if (available == 0) continue;
            _payOut(id, s, to, available);
            amounts[i] = available;
        }
    }

    function _checkWithdrawAuth(uint256 streamId, address to) private view {
        address holder = _requireOwned(streamId);
        if (to != holder && !_isAuthorized(holder, msg.sender, streamId)) {
            revert NotRecipientOrApproved(streamId, msg.sender);
        }
        if (to == address(0)) revert ZeroRecipient();
    }

    /// @dev Effects, then the transfer, then the event. Callers hold the guard.
    function _payOut(uint256 streamId, Stream storage s, address to, uint128 amount) private {
        s.withdrawn += amount;
        s.token.safeTransfer(to, amount);
        emit Withdrawn(streamId, to, amount);
    }

    // ---------------------------------------------------------------------
    // Cancel
    // ---------------------------------------------------------------------

    /// @notice Stop the stream. What has streamed so far stays withdrawable by the
    ///         recipient; the unstreamed remainder goes back to the sender.
    function cancel(uint256 streamId) external nonReentrant {
        Stream storage s = _get(streamId);
        if (msg.sender != s.sender) revert NotSender(streamId, msg.sender);
        if (!s.cancelable) revert NotCancelable(streamId);

        uint128 streamed = _streamedAmount(s);
        if (streamed == s.deposited) revert AlreadySettled(streamId);
        uint128 refund = s.deposited - streamed;

        // Freeze the stream at what has streamed. After this, streamed == deposited.
        s.deposited = streamed;
        s.canceled = true;
        s.cancelable = false;

        s.token.safeTransfer(s.sender, refund);
        emit Canceled(streamId, refund, streamed - s.withdrawn);
    }

    /// @notice Make a stream irrevocable. One-way switch, useful for vesting
    ///         grants where the recipient wants a hard guarantee.
    function renounceCancelability(uint256 streamId) external {
        Stream storage s = _get(streamId);
        if (msg.sender != s.sender) revert NotSender(streamId, msg.sender);
        if (!s.cancelable) revert NotCancelable(streamId);
        s.cancelable = false;
        emit CancelabilityRenounced(streamId);
    }

    /// @notice Burn the NFT of a stream that has been fully paid out.
    function burn(uint256 streamId) external {
        address holder = _requireOwned(streamId);
        if (!_isAuthorized(holder, msg.sender, streamId)) revert NotRecipientOrApproved(streamId, msg.sender);
        Stream storage s = _streams[streamId];
        if (s.withdrawn != s.deposited || _streamedAmount(s) != s.deposited) revert StreamNotDepleted(streamId);
        _burn(streamId);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    /// @notice On-chain metadata: JSON with an SVG card showing progress and status.
    function tokenURI(uint256 streamId) public view override returns (string memory) {
        _requireOwned(streamId);
        Stream storage s = _streams[streamId];
        uint128 streamed = _streamedAmount(s);
        return StreamSVG.tokenURI(
            StreamSVG.Card({
                streamId: streamId,
                token: address(s.token),
                symbol: _symbolOf(address(s.token)),
                deposited: s.deposited,
                withdrawn: s.withdrawn,
                streamed: streamed,
                endTime: s.endTime,
                status: _statusOf(s, streamed)
            })
        );
    }

    function getStream(uint256 streamId) external view returns (Stream memory) {
        return _get(streamId);
    }

    function recipientOf(uint256 streamId) external view returns (address) {
        return _requireOwned(streamId);
    }

    /// @notice Total amount that has streamed (withdrawn or not) at this block.
    function streamedAmountOf(uint256 streamId) external view returns (uint128) {
        return _streamedAmount(_get(streamId));
    }

    function withdrawableAmountOf(uint256 streamId) public view returns (uint128) {
        Stream storage s = _get(streamId);
        return _streamedAmount(s) - s.withdrawn;
    }

    function _get(uint256 streamId) private view returns (Stream storage s) {
        s = _streams[streamId];
        if (s.sender == address(0)) revert StreamNotFound(streamId);
    }

    /// @dev Same lifecycle names as the indexer API, so wallets and the API agree.
    function _statusOf(Stream storage s, uint128 streamed) private view returns (string memory) {
        if (s.withdrawn == s.deposited && streamed == s.deposited) return "Depleted";
        if (s.canceled) return "Canceled";
        if (block.timestamp < s.startTime) return "Pending";
        if (block.timestamp >= s.endTime) return "Settled";
        return "Streaming";
    }

    /// @dev `symbol()` is optional in ERC-20 and some tokens return bytes32, so
    ///      this never reverts: anything unexpected falls back to "TOKEN".
    function _symbolOf(address token) private view returns (string memory) {
        (bool ok, bytes memory data) = token.staticcall{gas: 50_000}(abi.encodeWithSignature("symbol()"));
        if (!ok || data.length < 64) return "TOKEN";
        // Validate the ABI layout before decoding, so a malformed return value
        // cannot make tokenURI revert.
        (uint256 offset, uint256 len) = abi.decode(data, (uint256, uint256));
        if (offset != 32 || len > 256 || data.length < 64 + len) return "TOKEN";
        return StreamSVG.sanitizeSymbol(abi.decode(data, (string)));
    }

    /// @dev Linear unlock between start and end, nothing before the cliff.
    ///      `deposited * elapsed` is at most 2^128 * 2^40, so uint256 cannot overflow.
    function _streamedAmount(Stream storage s) private view returns (uint128) {
        if (s.canceled) return s.deposited;
        uint256 nowTs = block.timestamp;
        if (nowTs < s.cliffTime) return 0;
        if (nowTs >= s.endTime) return s.deposited;
        uint256 elapsed = nowTs - s.startTime;
        uint256 duration = uint256(s.endTime) - s.startTime;
        return uint128((uint256(s.deposited) * elapsed) / duration);
    }
}
