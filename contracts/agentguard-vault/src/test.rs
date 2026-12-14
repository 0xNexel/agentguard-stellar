#![cfg(test)]

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Events, Ledger, MuxedAddress as _},
    token, vec, Address, BytesN, Env, MuxedAddress,
};

struct TestFixture<'a> {
    env: Env,
    owner: Address,
    agent: Address,
    merchant: Address,
    rogue: Address,
    asset: Address,
    token_client: token::Client<'a>,
    vault: AgentGuardVaultClient<'a>,
}

fn setup<'a>() -> TestFixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_700_000_000);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let rogue = Address::generate(&env);

    let sac_issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(sac_issuer);
    let asset = sac.address();
    let token_admin = token::StellarAssetClient::new(&env, &asset);
    let token_client = token::Client::new(&env, &asset);

    token_admin.mint(&owner, &500_000_000); // 50 XLM

    let contract_id = env.register(AgentGuardVault, ());
    let vault = AgentGuardVaultClient::new(&env, &contract_id);
    vault.initialize(&owner);
    vault.deposit(&owner, &asset, &250_000_000, &101); // 25 XLM

    let policy = AgentPolicy {
        per_tx_limit: 20_000_000,  // 2 XLM
        window_limit: 50_000_000,  // 5 XLM
        window_seconds: 86_400,    // 24h
        expires_at: 0,
        allowed_merchants: vec![&env, merchant.clone()],
        allow_any_merchant: false,
        allowed_assets: vec![&env, asset.clone()],
        active: true,
        label: symbol_short!("x402_bot"),
    };
    vault.set_policy(&agent, &policy);

    TestFixture {
        env,
        owner,
        agent,
        merchant,
        rogue,
        asset,
        token_client,
        vault,
    }
}

fn pid(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

#[test]
fn test_init_and_double_init_fails() {
    let f = setup();
    let res = f.vault.try_initialize(&f.owner);
    assert_eq!(res, Err(Ok(VaultError::AlreadyInitialized)));

    let summary = f.vault.get_summary();
    assert_eq!(summary.owner, f.owner);
    assert!(!summary.paused);
    assert_eq!(summary.total_payments, 0);
}

#[test]
fn test_deposit_and_legit_payment_flow() {
    let f = setup();

    assert_eq!(f.vault.get_vault_balance(&f.asset), 250_000_000);
    assert_eq!(f.token_client.balance(&f.merchant), 0);

    let status = f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &5_000_000,
        &pid(&f.env, 1),
        &symbol_short!("mkt_brief"),
    );

    // Confirm PaymentExecuted event was published by the vault during execute_payment
    assert_eq!(
        f.env
            .events()
            .all()
            .filter_by_contract(&f.vault.address)
            .events()
            .len(),
        1
    );

    assert!(status.active);
    assert!(!status.expired);
    assert_eq!(status.window_spent, 5_000_000);
    assert_eq!(status.window_remaining, 45_000_000);
    assert_eq!(status.tx_count, 1);
    assert_eq!(status.lifetime_spent, 5_000_000);

    assert_eq!(f.vault.get_vault_balance(&f.asset), 245_000_000);
    assert_eq!(f.token_client.balance(&f.merchant), 5_000_000);
    assert_eq!(f.vault.get_total_volume(&f.asset), 5_000_000);
    assert_eq!(f.vault.get_summary().total_payments, 1);
}

#[test]
fn test_rejects_exceeds_per_tx_limit() {
    let f = setup();
    let res = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &25_000_000, // > 20_000_000 per_tx_limit
        &pid(&f.env, 2),
        &symbol_short!("drain"),
    );
    assert_eq!(res, Err(Ok(VaultError::ExceedsPerTxLimit)));
    assert_eq!(f.token_client.balance(&f.merchant), 0);
}

#[test]
fn test_rejects_exceeds_window_limit_and_resets_after_window() {
    let f = setup();

    // Spend 20 + 20 = 40 out of 50 limit
    f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &20_000_000,
        &pid(&f.env, 10),
        &symbol_short!("step1"),
    );
    f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &20_000_000,
        &pid(&f.env, 11),
        &symbol_short!("step2"),
    );

    // Trying another 15 exceeds the 50 window limit (40 + 15 = 55)
    let res = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &15_000_000,
        &pid(&f.env, 12),
        &symbol_short!("step3"),
    );
    assert_eq!(res, Err(Ok(VaultError::ExceedsWindowLimit)));

    // Advance ledger timestamp past the 24h window
    f.env.ledger().set_timestamp(1_700_000_000 + 86_400);

    let before = f.vault.get_budget_status(&f.agent);
    assert_eq!(before.window_spent, 0);
    assert_eq!(before.window_remaining, 50_000_000);

    let after = f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &15_000_000,
        &pid(&f.env, 13),
        &symbol_short!("step4"),
    );
    assert_eq!(after.window_spent, 15_000_000);
    assert_eq!(after.window_remaining, 35_000_000);
    assert_eq!(after.tx_count, 3);
    assert_eq!(after.lifetime_spent, 55_000_000);
}

#[test]
fn test_rejects_rogue_merchant() {
    let f = setup();
    let res = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.rogue,
        &1_000_000,
        &pid(&f.env, 3),
        &symbol_short!("exfil"),
    );
    assert_eq!(res, Err(Ok(VaultError::MerchantNotAllowed)));
    assert_eq!(f.token_client.balance(&f.rogue), 0);
}

#[test]
fn test_allow_any_merchant_flag() {
    let f = setup();
    let open_policy = AgentPolicy {
        per_tx_limit: 10_000_000,
        window_limit: 30_000_000,
        window_seconds: 3_600,
        expires_at: 0,
        allowed_merchants: vec![&f.env],
        allow_any_merchant: true,
        allowed_assets: vec![&f.env, f.asset.clone()],
        active: true,
        label: symbol_short!("open_bot"),
    };
    f.vault.set_policy(&f.agent, &open_policy);

    let status = f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.rogue,
        &5_000_000,
        &pid(&f.env, 4),
        &symbol_short!("any_ok"),
    );
    assert_eq!(status.window_spent, 5_000_000);
    assert_eq!(f.token_client.balance(&f.rogue), 5_000_000);
}

#[test]
fn test_rejects_disallowed_asset() {
    let f = setup();
    let other_issuer = Address::generate(&f.env);
    let other_sac = f.env.register_stellar_asset_contract_v2(other_issuer);
    let other_asset = other_sac.address();

    let res = f.vault.try_execute_payment(
        &f.agent,
        &other_asset,
        &f.merchant,
        &1_000_000,
        &pid(&f.env, 5),
        &symbol_short!("bad_tok"),
    );
    assert_eq!(res, Err(Ok(VaultError::AssetNotAllowed)));
}

#[test]
fn test_rejects_expired_session() {
    let f = setup();
    let expiring_policy = AgentPolicy {
        per_tx_limit: 10_000_000,
        window_limit: 20_000_000,
        window_seconds: 3_600,
        expires_at: 1_700_000_500,
        allowed_merchants: vec![&f.env, f.merchant.clone()],
        allow_any_merchant: false,
        allowed_assets: vec![&f.env, f.asset.clone()],
        active: true,
        label: symbol_short!("tmp_bot"),
    };
    f.vault.set_policy(&f.agent, &expiring_policy);

    // Works before expiry
    f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &1_000_000,
        &pid(&f.env, 6),
        &symbol_short!("before"),
    );

    // Fails after expiry
    f.env.ledger().set_timestamp(1_700_000_501);
    let res = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &1_000_000,
        &pid(&f.env, 7),
        &symbol_short!("after"),
    );
    assert_eq!(res, Err(Ok(VaultError::SessionExpired)));
    assert!(f.vault.get_budget_status(&f.agent).expired);
}

#[test]
fn test_agent_kill_switch_freeze_and_unfreeze() {
    let f = setup();
    f.vault.set_agent_active(&f.agent, &false);

    let frozen = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &1_000_000,
        &pid(&f.env, 8),
        &symbol_short!("frozen"),
    );
    assert_eq!(frozen, Err(Ok(VaultError::AgentInactive)));

    f.vault.set_agent_active(&f.agent, &true);
    let ok = f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &1_000_000,
        &pid(&f.env, 9),
        &symbol_short!("resumed"),
    );
    assert!(ok.active);
    assert_eq!(ok.window_spent, 1_000_000);
}

#[test]
fn test_global_vault_pause_kill_switch() {
    let f = setup();
    f.vault.set_paused(&true);

    let paused_res = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &1_000_000,
        &pid(&f.env, 20),
        &symbol_short!("paused"),
    );
    assert_eq!(paused_res, Err(Ok(VaultError::VaultPaused)));
    assert!(f.vault.get_summary().paused);

    f.vault.set_paused(&false);
    let ok = f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &1_000_000,
        &pid(&f.env, 21),
        &symbol_short!("unpaused"),
    );
    assert_eq!(ok.window_spent, 1_000_000);
}

#[test]
fn test_replay_protection_duplicate_payment_id() {
    let f = setup();
    let dup_id = pid(&f.env, 42);

    f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &2_000_000,
        &dup_id,
        &symbol_short!("once"),
    );

    let replay = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &2_000_000,
        &dup_id,
        &symbol_short!("replay"),
    );
    assert_eq!(replay, Err(Ok(VaultError::DuplicateMemoNonce)));
}

#[test]
fn test_rejects_zero_and_negative_amounts_and_invalid_policy() {
    let f = setup();

    assert_eq!(
        f.vault
            .try_execute_payment(&f.agent, &f.asset, &f.merchant, &0, &pid(&f.env, 30), &symbol_short!("z")),
        Err(Ok(VaultError::InvalidAmount))
    );
    assert_eq!(
        f.vault
            .try_execute_payment(&f.agent, &f.asset, &f.merchant, &-100, &pid(&f.env, 31), &symbol_short!("n")),
        Err(Ok(VaultError::InvalidAmount))
    );
    assert_eq!(
        f.vault.try_deposit(&f.owner, &f.asset, &0, &1),
        Err(Ok(VaultError::InvalidAmount))
    );

    // Invalid: window_limit < per_tx_limit
    let bad_policy = AgentPolicy {
        per_tx_limit: 50_000_000,
        window_limit: 10_000_000,
        window_seconds: 60,
        expires_at: 0,
        allowed_merchants: vec![&f.env],
        allow_any_merchant: false,
        allowed_assets: vec![&f.env, f.asset.clone()],
        active: true,
        label: symbol_short!("bad"),
    };
    assert_eq!(
        f.vault.try_set_policy(&f.agent, &bad_policy),
        Err(Ok(VaultError::InvalidPolicy))
    );
}

#[test]
fn test_rejects_insufficient_vault_balance() {
    let f = setup();

    // Raise agent limit above vault balance (250_000_000)
    let high_policy = AgentPolicy {
        per_tx_limit: 300_000_000,
        window_limit: 300_000_000,
        window_seconds: 86_400,
        expires_at: 0,
        allowed_merchants: vec![&f.env, f.merchant.clone()],
        allow_any_merchant: false,
        allowed_assets: vec![&f.env, f.asset.clone()],
        active: true,
        label: symbol_short!("whale"),
    };
    f.vault.set_policy(&f.agent, &high_policy);

    let res = f.vault.try_execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &260_000_000,
        &pid(&f.env, 50),
        &symbol_short!("too_big"),
    );
    assert_eq!(res, Err(Ok(VaultError::InsufficientVaultBalance)));
}

#[test]
fn test_owner_withdraw_with_muxed_address_and_unauthorized_fails() {
    let f = setup();
    let muxed_dest = MuxedAddress::new(f.owner.clone(), 9001);
    let before_owner = f.token_client.balance(&f.owner);

    let rem = f.vault.withdraw(&f.asset, &muxed_dest, &100_000_000);
    assert_eq!(rem, 150_000_000);
    assert_eq!(f.token_client.balance(&f.owner), before_owner + 100_000_000);

    // Non-owner auth verification without mock_all_auths
    let env2 = Env::default();
    let owner2 = Address::generate(&env2);
    let cid2 = env2.register(AgentGuardVault, ());
    let client2 = AgentGuardVaultClient::new(&env2, &cid2);

    // Attempting initialize without auth must panic with HostError(Auth)
    assert!(client2.try_initialize(&owner2).is_err());
}

#[test]
fn test_check_payment_dry_run_matches_execution() {
    let f = setup();

    let preview = f
        .vault
        .check_payment(&f.agent, &f.asset, &f.merchant, &5_000_000);
    assert_eq!(preview.window_spent, 5_000_000);
    assert_eq!(preview.window_remaining, 45_000_000);

    // Dry-run must NOT mutate storage or balances
    assert_eq!(f.vault.get_budget_status(&f.agent).window_spent, 0);
    assert_eq!(f.vault.get_vault_balance(&f.asset), 250_000_000);

    // Bad merchant also rejected in dry-run
    let rogue_preview = f
        .vault
        .try_check_payment(&f.agent, &f.asset, &f.rogue, &1_000_000);
    assert_eq!(rogue_preview, Err(Ok(VaultError::MerchantNotAllowed)));

    // Actual execution matches preview
    let actual = f.vault.execute_payment(
        &f.agent,
        &f.asset,
        &f.merchant,
        &5_000_000,
        &pid(&f.env, 77),
        &symbol_short!("match"),
    );
    assert_eq!(actual.window_spent, preview.window_spent);
    assert_eq!(actual.window_remaining, preview.window_remaining);
}
