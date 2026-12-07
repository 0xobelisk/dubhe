module guild_inventory::inventory {
    use guild_inventory::resource_weapon;
    use std::signer;
    use std::string;

    public entry fun mint(
        actor: &signer, season: u32, item: u64, durability: u32, rarity: u8,
        name: vector<u8>, affixes: vector<u32>, armor: u32, pierce: u32, power: u64,
    ) {
        let physical = resource_weapon::layout_new_PhysicalStats(armor, pierce);
        let stats = resource_weapon::layout_new_WeaponStats(physical, power);
        let value = resource_weapon::new(durability, rarity, string::utf8(name), affixes, stats);
        resource_weapon::insert(actor, season, item, value);
    }

    public entry fun repair(actor: &signer, season: u32, item: u64, armor: u32) {
        let value = resource_weapon::read_existing(signer::address_of(actor), season, item);
        let stats = resource_weapon::get_stats(&value);
        let physical = resource_weapon::layout_get_WeaponStats__physical(&stats);
        let updated = resource_weapon::layout_new_WeaponStats(
            resource_weapon::layout_new_PhysicalStats(armor, resource_weapon::layout_get_PhysicalStats__pierce(&physical)),
            resource_weapon::layout_get_WeaponStats__power(&stats),
        );
        resource_weapon::set_stats(actor, season, item, updated);
    }
}
