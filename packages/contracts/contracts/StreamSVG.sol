// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title StreamSVG
/// @notice Renders the ERC-721 metadata for a stream: a JSON document with an
///         embedded SVG card, both base64-encoded, so wallets and marketplaces
///         can display a stream without any off-chain server.
/// @dev Pure rendering only. Anything that comes from the token contract (its
///      symbol) is untrusted and is sanitised before it touches JSON or SVG.
library StreamSVG {
    using Strings for uint256;
    using Strings for address;

    struct Card {
        uint256 streamId;
        address token;
        string symbol;
        uint256 deposited;
        uint256 withdrawn;
        uint256 streamed;
        uint256 endTime;
        string status;
    }

    uint256 private constant MAX_SYMBOL_LENGTH = 12;

    function tokenURI(Card memory c) internal pure returns (string memory) {
        string memory image = Base64.encode(bytes(svg(c)));
        string memory json = string.concat(
            '{"name":"StreamVault #',
            c.streamId.toString(),
            '","description":"A StreamVault payment stream. The holder of this NFT receives the streamed tokens.",',
            '"attributes":[',
            _attr("Status", c.status, ""),
            ",",
            _attr("Token", c.token.toHexString(), ""),
            ",",
            _attr("Symbol", c.symbol, ""),
            ",",
            _attr("Deposited", c.deposited.toString(), "number"),
            ",",
            _attr("Withdrawn", c.withdrawn.toString(), "number"),
            ",",
            _attr("Streamed", c.streamed.toString(), "number"),
            ",",
            _attr("End time", c.endTime.toString(), "date"),
            '],"image":"data:image/svg+xml;base64,',
            image,
            '"}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }

    function svg(Card memory c) internal pure returns (string memory) {
        uint256 pct = progressPercent(c.streamed, c.deposited);
        // The bar is 280px wide at 100%.
        string memory barWidth = ((pct * 280) / 100).toString();
        return string.concat(
            '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="220" viewBox="0 0 360 220">',
            '<rect width="360" height="220" rx="16" fill="#0f172a"/>',
            '<text x="40" y="52" font-family="monospace" font-size="20" fill="#f8fafc">StreamVault #',
            c.streamId.toString(),
            "</text>",
            '<text x="40" y="80" font-family="monospace" font-size="13" fill="#94a3b8">',
            c.symbol,
            " / ",
            c.status,
            "</text>",
            '<rect x="40" y="110" width="280" height="14" rx="7" fill="#1e293b"/>',
            '<rect x="40" y="110" width="',
            barWidth,
            '" height="14" rx="7" fill="#38bdf8"/>',
            '<text x="40" y="150" font-family="monospace" font-size="13" fill="#e2e8f0">',
            pct.toString(),
            "% streamed</text>",
            '<text x="40" y="176" font-family="monospace" font-size="11" fill="#94a3b8">deposited ',
            c.deposited.toString(),
            "</text>",
            '<text x="40" y="194" font-family="monospace" font-size="11" fill="#94a3b8">withdrawn ',
            c.withdrawn.toString(),
            "</text>",
            "</svg>"
        );
    }

    /// @notice Whole-number percentage of the deposit that has streamed.
    ///         A stream canceled before anything streamed has nothing deposited
    ///         left; it reads as 0%.
    function progressPercent(uint256 streamed, uint256 deposited) internal pure returns (uint256) {
        if (deposited == 0) return 0;
        return (streamed * 100) / deposited;
    }

    /// @notice Keeps only ASCII letters and digits, up to 12 characters. A token
    ///         controls its own symbol, so without this it could inject quotes
    ///         into the JSON or markup into the SVG.
    function sanitizeSymbol(string memory raw) internal pure returns (string memory) {
        bytes memory input = bytes(raw);
        uint256 n = 0;
        for (uint256 i = 0; i < input.length && n < MAX_SYMBOL_LENGTH; ++i) {
            if (_isAlnum(input[i])) ++n;
        }
        if (n == 0) return "TOKEN";
        bytes memory out = new bytes(n);
        uint256 j = 0;
        for (uint256 i = 0; j < n; ++i) {
            if (_isAlnum(input[i])) out[j++] = input[i];
        }
        return string(out);
    }

    function _isAlnum(bytes1 ch) private pure returns (bool) {
        return (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a);
    }

    /// @dev `displayType` "" renders a string trait; "number" or "date" render a bare number.
    function _attr(string memory key, string memory value, string memory displayType) private pure returns (string memory) {
        return bytes(displayType).length == 0
            ? string.concat('{"trait_type":"', key, '","value":"', value, '"}')
            : string.concat('{"trait_type":"', key, '","display_type":"', displayType, '","value":', value, "}");
    }
}
