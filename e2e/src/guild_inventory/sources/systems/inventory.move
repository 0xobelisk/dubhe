module guild_inventory::inventory {
    use dubhe::dapp_service::UserStorage;
    use dubhe::dapp_system;
    use guild_inventory::dapp_key;
    use guild_inventory::physical_stats;
    use guild_inventory::weapon;
    use guild_inventory::weapon_stats::{Self, WeaponStats};
    use std::ascii::{Self, String};
    use sui::bcs::to_bytes;

    public entry fun mint(
        owner: &mut UserStorage, season: u32, item: u64, durability: u32, rarity: u8,
        name: vector<u8>, affixes: vector<u32>, armor: u32, pierce: u32, power: u64,
        ctx: &mut TxContext,
    ) {
        assert!(!name.is_empty() && name.length() <= 64 && affixes.length() <= 8, 0);
        let stats = weapon_stats::new(physical_stats::new(armor, pierce), power);
        weapon::mint(owner, season, item, durability, rarity, ascii::string(name), affixes, stats, ctx);
    }

    public entry fun repair(
        owner: &mut UserStorage, season: u32, item: u64, armor: u32, ctx: &mut TxContext,
    ) {
        weapon::ensure_has(owner, season, item);
        let stats = weapon::get_stats(owner, season, item);
        let physical = weapon_stats::get_physical(&stats);
        let next = weapon_stats::new(
            physical_stats::new(armor, physical_stats::get_pierce(&physical)),
            weapon_stats::get_power(&stats),
        );
        weapon::set_stats(owner, season, item, next, ctx);
    }

    public entry fun transfer_weapon(
        source: &mut UserStorage, target: &mut UserStorage, season: u32, item: u64,
        ctx: &TxContext,
    ) {
        dapp_system::transfer_user_record(
            dapp_key::new(), source, target,
            vector[b"weapon", to_bytes(&season), to_bytes(&item)],
            vector[b"durability", b"rarity", b"name", b"affixes", b"stats"], ctx,
        );
    }

    public fun read(owner: &UserStorage, season: u32, item: u64): (bool, u32, u8, String, vector<u32>, WeaponStats) {
        if (!weapon::has(owner, season, item)) {
            return (false, 0, 0, ascii::string(vector[]), vector[], weapon_stats::new(physical_stats::new(0, 0), 0))
        };
        let (durability, rarity, name, affixes, stats) = weapon::get(owner, season, item);
        (true, durability, rarity, name, affixes, stats)
    }
}
