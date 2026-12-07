// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "./codegen/DubheStorage.sol";

contract GuildInventory is DubheStorage {
    function mint(
        uint32 season, uint64 item, uint32 durability, uint8 rarity,
        string calldata name, uint32[] calldata affixes, WeaponStats calldata stats
    ) external {
        require(!get_weapon(msg.sender, season, item).present, "Already owned");
        bytes calldata label = bytes(name);
        require(label.length > 0 && label.length <= 64 && affixes.length <= 8, "Invalid equipment metadata");
        for (uint256 i; i < label.length; ++i) require(uint8(label[i]) < 128, "Expected ASCII name");
        _set_weapon(season, item, durability, rarity, name, affixes, stats);
    }

    function repair(uint32 season, uint64 item, uint32 armor) external {
        Resource_weapon memory weapon = get_weapon(msg.sender, season, item);
        require(weapon.present, "Missing weapon");
        weapon.field_stats.field_physical.field_armor = armor;
        _set_weapon(
            season, item, weapon.field_durability, weapon.field_rarity,
            weapon.field_name, weapon.field_affixes, weapon.field_stats
        );
    }

    function transferWeapon(address recipient, uint32 season, uint64 item) external {
        _transfer_weapon(recipient, season, item);
    }
}
