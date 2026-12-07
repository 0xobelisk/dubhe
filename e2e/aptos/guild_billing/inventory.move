module guild_inventory::inventory {
    use guild_inventory::resource_notice;
    use guild_inventory::resource_weapon;
    use std::signer;
    use std::string;

    public entry fun mint(actor: &signer, season: u32, item: u64, name: vector<u8>) {
        let physical = resource_weapon::layout_new_PhysicalStats(12, 15);
        let stats = resource_weapon::layout_new_WeaponStats(physical, 9007199254740997);
        let value = resource_weapon::new(25, 4, string::utf8(name), vector[7, 23], stats);
        resource_weapon::insert(actor, season, item, value);
    }

    public entry fun repair(actor: &signer, season: u32, item: u64, armor: u32) {
        resource_weapon::set_field_stats_field_physical_field_armor(actor, season, item, armor);
    }

    public entry fun discard(actor: &signer, season: u32, item: u64) {
        resource_weapon::discard(actor, season, item);
    }

    public entry fun set_notice(actor: &signer, value: u32) {
        assert!(signer::address_of(actor) == @guild_inventory, 1);
        resource_notice::save(resource_notice::new(value));
    }
}
