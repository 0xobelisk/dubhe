// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "./codegen/DubheStorage.sol";

contract GuildInventory is DubheStorage {
    function mint(uint32 season, uint64 item, uint32 durability, uint8 rarity) external {
        require(!get_weapon(msg.sender, season, item).present, "Already owned");
        _set_weapon(season, item, durability, rarity);
    }

    function repair(uint32 season, uint64 item, uint32 durability) external {
        Resource_weapon memory weapon = get_weapon(msg.sender, season, item);
        require(weapon.present, "Missing weapon");
        _set_weapon(season, item, durability, weapon.field_rarity);
    }

    function transferWeapon(address recipient, uint32 season, uint64 item) external {
        _transfer_weapon(recipient, season, item);
    }
}
