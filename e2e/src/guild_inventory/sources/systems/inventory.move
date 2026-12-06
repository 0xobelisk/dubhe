module guild_inventory::inventory {
    use dubhe::dapp_service::UserStorage;
    use dubhe::dapp_system;
    use guild_inventory::dapp_key;
    use guild_inventory::weapon;
    use sui::bcs::to_bytes;

    public entry fun mint(
        owner: &mut UserStorage, season: u32, item: u64, durability: u32, rarity: u8,
        ctx: &mut TxContext,
    ) {
        weapon::mint(owner, season, item, durability, rarity, ctx);
    }

    public entry fun repair(
        owner: &mut UserStorage, season: u32, item: u64, durability: u32, ctx: &mut TxContext,
    ) {
        weapon::ensure_has(owner, season, item);
        weapon::set_durability(owner, season, item, durability, ctx);
    }

    public entry fun transfer_weapon(
        source: &mut UserStorage, target: &mut UserStorage, season: u32, item: u64,
        ctx: &TxContext,
    ) {
        dapp_system::transfer_user_record(
            dapp_key::new(), source, target,
            vector[b"weapon", to_bytes(&season), to_bytes(&item)],
            vector[b"durability", b"rarity"], ctx,
        );
    }

    public fun read(owner: &UserStorage, season: u32, item: u64): (bool, u32, u8) {
        if (!weapon::has(owner, season, item)) return (false, 0, 0);
        let (durability, rarity) = weapon::get(owner, season, item);
        (true, durability, rarity)
    }
}
