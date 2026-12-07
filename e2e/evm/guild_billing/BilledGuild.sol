// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "./codegen/DubheStorage.sol";

contract BilledGuild is DubheStorage {
    constructor(address treasury, uint256 baseFee, uint256 byteFee)
        DubheStorage(treasury, baseFee, byteFee) {}

    function mint(uint32 season, uint64 item, string calldata name) external {
        require(!get_weapon(msg.sender, season, item).present, "Already owned");
        require(bytes(name).length > 0 && bytes(name).length <= 64, "Invalid name");
        uint32[] memory affixes = new uint32[](2);
        affixes[0] = 7;
        affixes[1] = 23;
        _set_weapon(season, item, 25, 4, name, affixes, WeaponStats(PhysicalStats(12, 15), 9007199254740997));
    }

    function repair(uint32 season, uint64 item, uint32 armor) external {
        _dubhe_update_weapon_field_stats_field_physical_field_armor(season, item, armor);
    }

    function transferWeapon(address recipient, uint32 season, uint64 item) external {
        _transfer_weapon(recipient, season, item);
    }

    function discard(uint32 season, uint64 item) external {
        _delete_weapon(season, item);
    }

    function setNotice(uint32 value) external {
        require(msg.sender == dubheSponsor, "Not sponsor");
        _set_notice(value);
    }
}
