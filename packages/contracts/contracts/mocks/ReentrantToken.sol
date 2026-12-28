// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

interface IStreamVaultLike {
    function withdraw(uint256 streamId, address to, uint128 amount) external;
    function cancel(uint256 streamId) external;
}

/// @notice Malicious token that tries to re-enter the vault on every outgoing
///         transfer. Used to prove the reentrancy guard holds.
contract ReentrantToken is ERC20 {
    enum Attack { None, Withdraw, Cancel }

    IStreamVaultLike public vault;
    Attack public attack;
    uint256 public targetStream;
    bool public reentered;
    bytes public lastRevert;

    constructor() ERC20("Evil", "EVIL") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(IStreamVaultLike vault_, Attack attack_, uint256 streamId) external {
        vault = vault_;
        attack = attack_;
        targetStream = streamId;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (attack != Attack.None && from == address(vault)) {
            Attack a = attack;
            attack = Attack.None; // one shot
            reentered = true;
            if (a == Attack.Withdraw) {
                try vault.withdraw(targetStream, tx.origin, 1) {} catch (bytes memory err) { lastRevert = err; }
            } else {
                try vault.cancel(targetStream) {} catch (bytes memory err) { lastRevert = err; }
            }
        }
    }
}
