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

#[test]
fn test_multi_agent_budget_and_freeze_isolation() {
    let f = setup();
    let agent_b = Address::generate(&f.env);

    let policy_b = AgentPolicy {
        per_tx_limit: 10_000_000,
        window_limit: 30_000_000,
        window_seconds: 3_600,
        expires_at: 0,
        allowed_merchants: vec![&f.env, f.merchant.clone()],
        allow_any_merchant: false,
        allowed_assets: vec![&f.env, f.asset.clone()],
        active: true,
        label: symbol_short!("ops_bot"),
    };
    f.vault.set_policy(&agent_b, &policy_b);

    // Exhaust agent A (50_000_000 across 3 payments) and freeze agent A
    f.vault.execute_payment(&f.agent, &f.asset, &f.merchant, &20_000_000, &pid(&f.env, 101), &symbol_short!("a1"));
    f.vault.execute_payment(&f.agent, &f.asset, &f.merchant, &20_000_000, &pid(&f.env, 102), &symbol_short!("a2"));
    f.vault.execute_payment(&f.agent, &f.asset, &f.merchant, &10_000_000, &pid(&f.env, 103), &symbol_short!("a3"));
    f.vault.set_agent_active(&f.agent, &false);

    // Agent A is blocked
    assert_eq!(
        f.vault.try_execute_payment(&f.agent, &f.asset, &f.merchant, &1_000_000, &pid(&f.env, 104), &symbol_short!("a4")),
        Err(Ok(VaultError::AgentInactive))
    );

    // Agent B retains full isolated budget and active status
    let b_before = f.vault.get_budget_status(&agent_b);
    assert_eq!(b_before.window_spent, 0);
    assert_eq!(b_before.window_remaining, 30_000_000);

    let b_after = f.vault.execute_payment(&agent_b, &f.asset, &f.merchant, &10_000_000, &pid(&f.env, 105), &symbol_short!("b1"));
    assert_eq!(b_after.window_spent, 10_000_000);
    assert_eq!(b_after.window_remaining, 20_000_000);
    assert_eq!(b_after.tx_count, 1);
}

#[test]
fn test_invariant_randomized_stress_sequence() {
    let f = setup();
    // Fund owner extra for random deposits during stress run
    let sac_admin = token::StellarAssetClient::new(&f.env, &f.asset);
    sac_admin.mint(&f.owner, &2_000_000_000);

    let mut total_deposited: i128 = 250_000_000;
    let mut owner_withdrawn: i128 = 0;
    let mut cumulative_paid: i128 = 0;
    let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut now: u64 = 1_700_000_000;

    for step in 0_u64..60_u64 {
        // xorshift64 PRNG
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;

        // Deterministic unique 32-byte payment_id per step
        let mut raw_id = [0_u8; 32];
        raw_id[0..8].copy_from_slice(&step.to_le_bytes());
        raw_id[8..16].copy_from_slice(&seed.to_le_bytes());
        let p_id = BytesN::from_array(&f.env, &raw_id);

        match seed % 6 {
            0 => {
                // Valid payment within per_tx_limit (1..=15 XLM / 10)
                let amt = ((seed % 15) + 1) as i128 * 1_000_000;
                let res = f.vault.try_execute_payment(
                    &f.agent,
                    &f.asset,
                    &f.merchant,
                    &amt,
                    &p_id,
                    &symbol_short!("stress"),
                );
                if res.is_ok() {
                    cumulative_paid += amt;
                }
            }
            1 => {
                // Over per_tx_limit attempt must ALWAYS reject
                let amt = 21_000_000 + ((seed % 20) as i128 * 1_000_000);
                let res = f.vault.try_execute_payment(
                    &f.agent,
                    &f.asset,
                    &f.merchant,
                    &amt,
                    &p_id,
                    &symbol_short!("ov_lim"),
                );
                assert!(res.is_err());
            }
            2 => {
                // Rogue merchant attempt must ALWAYS reject
                let res = f.vault.try_execute_payment(
                    &f.agent,
                    &f.asset,
                    &f.rogue,
                    &1_000_000,
                    &p_id,
                    &symbol_short!("rogue"),
                );
                assert!(res.is_err());
            }
            3 => {
                // Jump ledger clock forward by 1h..=30h across rolling windows
                now += ((seed % 30) + 1) * 3_600;
                f.env.ledger().set_timestamp(now);
            }
            4 => {
                // Random owner deposit
                let dep = ((seed % 5) + 1) as i128 * 10_000_000;
                f.vault.deposit(&f.owner, &f.asset, &dep, &step);
                total_deposited += dep;
            }
            _ => {
                // Toggle pause briefly or withdraw safely via MuxedAddress
                let bal = f.vault.get_vault_balance(&f.asset);
                if bal >= 15_000_000 && (seed & 1) == 0 {
                    let mux = MuxedAddress::new(f.owner.clone(), step + 1000);
                    f.vault.withdraw(&f.asset, &mux, &5_000_000);
                    owner_withdrawn += 5_000_000;
                } else {
                    f.vault.set_paused(&true);
                    assert_eq!(
                        f.vault.try_execute_payment(&f.agent, &f.asset, &f.merchant, &1_000_000, &p_id, &symbol_short!("ps")),
                        Err(Ok(VaultError::VaultPaused))
                    );
                    f.vault.set_paused(&false);
                }
            }
        }

        // Verify strict invariants after EVERY step
        let vault_bal = f.vault.get_vault_balance(&f.asset);
        let merchant_bal = f.token_client.balance(&f.merchant);
        let rogue_bal = f.token_client.balance(&f.rogue);
        let budget = f.vault.get_budget_status(&f.agent);

        assert_eq!(merchant_bal, cumulative_paid);
        assert_eq!(rogue_bal, 0);
        assert_eq!(vault_bal + merchant_bal + owner_withdrawn, total_deposited);
        assert_eq!(f.vault.get_total_volume(&f.asset), cumulative_paid);
        assert!(budget.window_spent <= budget.window_limit);
        assert_eq!(budget.window_remaining, budget.window_limit - budget.window_spent);
    }
}

#[test]
fn test_policy_update_preserves_window_usage_and_enforces_lowered_cap() {
    let f = setup();
    f.vault.execute_payment(&f.agent, &f.asset, &f.merchant, &15_000_000, &pid(&f.env, 120), &symbol_short!("p1"));

    // Owner lowers window_limit to 20_000_000 while 15_000_000 is already spent
    let tighter = AgentPolicy {
        per_tx_limit: 10_000_000,
        window_limit: 20_000_000,
        window_seconds: 86_400,
        expires_at: 0,
        allowed_merchants: vec![&f.env, f.merchant.clone()],
        allow_any_merchant: false,
        allowed_assets: vec![&f.env, f.asset.clone()],
        active: true,
        label: symbol_short!("tight"),
    };
    f.vault.set_policy(&f.agent, &tighter);

    let st = f.vault.get_budget_status(&f.agent);
    assert_eq!(st.window_spent, 15_000_000);
    assert_eq!(st.window_remaining, 5_000_000);

    // 6 XLM / 10 = 6_000_000 must now fail ExceedsWindowLimit
    assert_eq!(
        f.vault.try_execute_payment(&f.agent, &f.asset, &f.merchant, &6_000_000, &pid(&f.env, 121), &symbol_short!("p2")),
        Err(Ok(VaultError::ExceedsWindowLimit))
    );
    // 5_000_000 succeeds cleanly
    f.vault.execute_payment(&f.agent, &f.asset, &f.merchant, &5_000_000, &pid(&f.env, 122), &symbol_short!("p3"));
}

#[test]
fn test_window_boundary_exact_reset_timestamp() {
    let f = setup();
    f.vault.execute_payment(&f.agent, &f.asset, &f.merchant, &20_000_000, &pid(&f.env, 130), &symbol_short!("b1"));

    // 1 second before window_seconds (86_400) has elapsed: still counted
    f.env.ledger().set_timestamp(1_700_000_000 + 86_399);
    assert_eq!(f.vault.get_budget_status(&f.agent).window_spent, 20_000_000);

    // Exact boundary timestamp: rolls over cleanly
    f.env.ledger().set_timestamp(1_700_000_000 + 86_400);
    let after = f.vault.get_budget_status(&f.agent);
    assert_eq!(after.window_spent, 0);
    assert_eq!(after.window_remaining, 50_000_000);
}

#[test]
fn test_uninitialized_vault_rejects_all_operations() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(AgentGuardVault, ());
    let client = AgentGuardVaultClient::new(&env, &contract_id);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let asset = Address::generate(&env);

    assert_eq!(client.try_get_summary(), Err(Ok(VaultError::NotInitialized)));
    assert_eq!(client.try_deposit(&owner, &asset, &100, &1), Err(Ok(VaultError::NotInitialized)));
    assert_eq!(client.try_set_paused(&true), Err(Ok(VaultError::NotInitialized)));
    assert_eq!(client.try_get_policy(&agent), Err(Ok(VaultError::NotInitialized)));
}

#[test]
fn test_withdraw_rejects_zero_and_over_balance() {
    let f = setup();
    let mux = MuxedAddress::new(f.owner.clone(), 42);

    assert_eq!(f.vault.try_withdraw(&f.asset, &mux, &0), Err(Ok(VaultError::InvalidAmount)));
    assert_eq!(f.vault.try_withdraw(&f.asset, &mux, &-5), Err(Ok(VaultError::InvalidAmount)));
    assert_eq!(
        f.vault.try_withdraw(&f.asset, &mux, &300_000_000),
        Err(Ok(VaultError::InsufficientVaultBalance))
    );
}

#[test]
fn test_multiple_allowed_assets_and_merchants() {
    let f = setup();
    let merchant2 = Address::generate(&f.env);
    let issuer2 = Address::generate(&f.env);
    let sac2 = f.env.register_stellar_asset_contract_v2(issuer2);
    let asset2 = sac2.address();
    let admin2 = token::StellarAssetClient::new(&f.env, &asset2);
    let client2 = token::Client::new(&f.env, &asset2);

    admin2.mint(&f.owner, &100_000_000);
    f.vault.deposit(&f.owner, &asset2, &100_000_000, &202);

    let multi_policy = AgentPolicy {
        per_tx_limit: 20_000_000,
        window_limit: 40_000_000,
        window_seconds: 86_400,
        expires_at: 0,
        allowed_merchants: vec![&f.env, f.merchant.clone(), merchant2.clone()],
        allow_any_merchant: false,
        allowed_assets: vec![&f.env, f.asset.clone(), asset2.clone()],
        active: true,
        label: symbol_short!("multi"),
    };
    f.vault.set_policy(&f.agent, &multi_policy);

    f.vault.execute_payment(&f.agent, &f.asset, &f.merchant, &10_000_000, &pid(&f.env, 140), &symbol_short!("m1"));
    f.vault.execute_payment(&f.agent, &asset2, &merchant2, &15_000_000, &pid(&f.env, 141), &symbol_short!("m2"));

    assert_eq!(f.token_client.balance(&f.merchant), 10_000_000);
    assert_eq!(client2.balance(&merchant2), 15_000_000);
    assert_eq!(f.vault.get_total_volume(&asset2), 15_000_000);
}
