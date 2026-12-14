#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, MuxedAddress, Symbol, Vec,
};

const INSTANCE_TTL_THRESHOLD: u32 = 17_280; // ~1 day (5s ledgers)
const INSTANCE_TTL_EXTEND: u32 = 518_400; // ~30 days
const PERSISTENT_TTL_THRESHOLD: u32 = 17_280;
const PERSISTENT_TTL_EXTEND: u32 = 518_400;
const NONCE_TTL_THRESHOLD: u32 = 17_280;
const NONCE_TTL_EXTEND: u32 = 120_960; // ~7 days

/// Contract error codes returned by AgentGuardVault.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    VaultPaused = 3,
    AgentNotFound = 4,
    AgentInactive = 5,
    SessionExpired = 6,
    InvalidAmount = 7,
    ExceedsPerTxLimit = 8,
    ExceedsWindowLimit = 9,
    MerchantNotAllowed = 10,
    AssetNotAllowed = 11,
    InvalidPolicy = 12,
    InsufficientVaultBalance = 13,
    DuplicateMemoNonce = 14,
}

/// Storage keys for instance, persistent, and temporary state.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Owner,
    Paused,
    Policy(Address),
    Usage(Address),
    Nonce(Address, BytesN<32>),
    TotalPayments,
    TotalVolume(Address),
}

/// Spending policy governing an AI agent's autonomous payments.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub per_tx_limit: i128,
    pub window_limit: i128,
    pub window_seconds: u64,
    pub expires_at: u64,
    pub allowed_merchants: Vec<Address>,
    pub allow_any_merchant: bool,
    pub allowed_assets: Vec<Address>,
    pub active: bool,
    pub label: Symbol,
}

/// Rolling spending state tracked per agent.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentUsage {
    pub window_start: u64,
    pub window_spent: i128,
    pub tx_count: u64,
    pub lifetime_spent: i128,
    pub last_payment_at: u64,
}

/// Global vault metadata summary.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultSummary {
    pub owner: Address,
    pub paused: bool,
    pub total_payments: u64,
}

/// Live budget view for an agent at the current ledger timestamp.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BudgetStatus {
    pub active: bool,
    pub expired: bool,
    pub per_tx_limit: i128,
    pub window_limit: i128,
    pub window_spent: i128,
    pub window_remaining: i128,
    pub window_resets_at: u64,
    pub tx_count: u64,
    pub lifetime_spent: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultInitialized {
    #[topic]
    pub owner: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositReceived {
    #[topic]
    pub from: Address,
    #[topic]
    pub asset: Address,
    pub amount: i128,
    pub department_memo: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyConfigured {
    #[topic]
    pub agent: Address,
    pub per_tx_limit: i128,
    pub window_limit: i128,
    pub window_seconds: u64,
    pub expires_at: u64,
    pub active: bool,
    pub label: Symbol,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentStatusChanged {
    #[topic]
    pub agent: Address,
    pub active: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultPauseChanged {
    #[topic]
    pub owner: Address,
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentExecuted {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    #[topic]
    pub asset: Address,
    pub amount: i128,
    pub payment_id: BytesN<32>,
    pub resource_tag: Symbol,
    pub window_spent: i128,
    pub window_remaining: i128,
    pub timestamp: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnerWithdrew {
    #[topic]
    pub owner: Address,
    #[topic]
    pub asset: Address,
    pub to: MuxedAddress,
    pub amount: i128,
}

#[contract]
pub struct AgentGuardVault;

#[contractimpl]
impl AgentGuardVault {
    /// Initializes the vault with a single owner address. Can only be called once.
    pub fn initialize(env: Env, owner: Address) -> Result<(), VaultError> {
        owner.require_auth();
        if env.storage().instance().has(&DataKey::Owner) {
            return Err(VaultError::AlreadyInitialized);
        }

        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(&DataKey::TotalPayments, &0_u64);
        extend_instance_ttl(&env);

        VaultInitialized { owner }.publish(&env);
        Ok(())
    }

    /// Deposits tokens into the vault and returns the updated vault balance for that asset.
    pub fn deposit(
        env: Env,
        from: Address,
        asset: Address,
        amount: i128,
        department_memo: u64,
    ) -> Result<i128, VaultError> {
        require_initialized(&env)?;
        from.require_auth();

        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let contract_addr = env.current_contract_address();
        let token_client = token::Client::new(&env, &asset);
        token_client.transfer(&from, &contract_addr, &amount);
        extend_instance_ttl(&env);

        DepositReceived {
            from,
            asset,
            amount,
            department_memo,
        }
        .publish(&env);

        Ok(token_client.balance(&contract_addr))
    }

    /// Creates or updates the spending policy for a specific AI agent (owner-only).
    pub fn set_policy(env: Env, agent: Address, policy: AgentPolicy) -> Result<(), VaultError> {
        let owner = require_owner(&env)?;
        owner.require_auth();

        if policy.per_tx_limit <= 0
            || policy.window_limit < policy.per_tx_limit
            || policy.window_seconds == 0
            || policy.allowed_assets.is_empty()
        {
            return Err(VaultError::InvalidPolicy);
        }

        let policy_key = DataKey::Policy(agent.clone());
        env.storage().persistent().set(&policy_key, &policy);
        extend_persistent_ttl(&env, &policy_key);

        let usage_key = DataKey::Usage(agent.clone());
        if !env.storage().persistent().has(&usage_key) {
            let initial_usage = AgentUsage {
                window_start: 0,
                window_spent: 0,
                tx_count: 0,
                lifetime_spent: 0,
                last_payment_at: 0,
            };
            env.storage().persistent().set(&usage_key, &initial_usage);
        }
        extend_persistent_ttl(&env, &usage_key);
        extend_instance_ttl(&env);

        PolicyConfigured {
            agent,
            per_tx_limit: policy.per_tx_limit,
            window_limit: policy.window_limit,
            window_seconds: policy.window_seconds,
            expires_at: policy.expires_at,
            active: policy.active,
            label: policy.label,
        }
        .publish(&env);

        Ok(())
    }

    /// Enables or freezes a single agent key without affecting other agents (owner-only).
    pub fn set_agent_active(env: Env, agent: Address, active: bool) -> Result<(), VaultError> {
        let owner = require_owner(&env)?;
        owner.require_auth();

        let policy_key = DataKey::Policy(agent.clone());
        let mut policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&policy_key)
            .ok_or(VaultError::AgentNotFound)?;

        policy.active = active;
        env.storage().persistent().set(&policy_key, &policy);
        extend_persistent_ttl(&env, &policy_key);
        extend_instance_ttl(&env);

        AgentStatusChanged { agent, active }.publish(&env);
        Ok(())
    }

    /// Global emergency kill-switch pausing or unpausing all agent payments (owner-only).
    pub fn set_paused(env: Env, paused: bool) -> Result<(), VaultError> {
        let owner = require_owner(&env)?;
        owner.require_auth();

        env.storage().instance().set(&DataKey::Paused, &paused);
        extend_instance_ttl(&env);

        VaultPauseChanged { owner, paused }.publish(&env);
        Ok(())
    }

    /// Executes a policy-checked payment on behalf of an AI agent.
    pub fn execute_payment(
        env: Env,
        agent: Address,
        asset: Address,
        merchant: Address,
        amount: i128,
        payment_id: BytesN<32>,
        resource_tag: Symbol,
    ) -> Result<BudgetStatus, VaultError> {
        require_initialized(&env)?;
        agent.require_auth();

        if is_paused(&env) {
            return Err(VaultError::VaultPaused);
        }
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let nonce_key = DataKey::Nonce(agent.clone(), payment_id.clone());
        if env.storage().temporary().has(&nonce_key) {
            return Err(VaultError::DuplicateMemoNonce);
        }

        let (policy, mut usage) = load_agent_state(&env, &agent)?;
        let now = env.ledger().timestamp();

        validate_payment_against_policy(&env, &policy, &usage, &asset, &merchant, amount, now)?;

        if usage.window_start == 0 || now >= usage.window_start.saturating_add(policy.window_seconds)
        {
            usage.window_start = now;
            usage.window_spent = 0;
        }

        let new_spent = usage
            .window_spent
            .checked_add(amount)
            .ok_or(VaultError::ExceedsWindowLimit)?;

        usage.window_spent = new_spent;
        usage.tx_count = usage.tx_count.saturating_add(1);
        usage.lifetime_spent = usage.lifetime_spent.saturating_add(amount);
        usage.last_payment_at = now;

        let contract_addr = env.current_contract_address();
        let token_client = token::Client::new(&env, &asset);
        if token_client.balance(&contract_addr) < amount {
            return Err(VaultError::InsufficientVaultBalance);
        }

        token_client.transfer(&contract_addr, &merchant, &amount);

        let policy_key = DataKey::Policy(agent.clone());
        let usage_key = DataKey::Usage(agent.clone());
        env.storage().persistent().set(&usage_key, &usage);
        extend_persistent_ttl(&env, &policy_key);
        extend_persistent_ttl(&env, &usage_key);

        env.storage().temporary().set(&nonce_key, &true);
        env.storage()
            .temporary()
            .extend_ttl(&nonce_key, NONCE_TTL_THRESHOLD, NONCE_TTL_EXTEND);

        let total_payments: u64 = env
            .storage()
            .instance()
            .get(&DataKey::TotalPayments)
            .unwrap_or(0_u64)
            .saturating_add(1);
        env.storage()
            .instance()
            .set(&DataKey::TotalPayments, &total_payments);

        let vol_key = DataKey::TotalVolume(asset.clone());
        let total_vol: i128 = env
            .storage()
            .instance()
            .get(&vol_key)
            .unwrap_or(0_i128)
            .saturating_add(amount);
        env.storage().instance().set(&vol_key, &total_vol);
        extend_instance_ttl(&env);

        let status = build_budget_status(&policy, &usage, now);

        PaymentExecuted {
            agent,
            merchant,
            asset,
            amount,
            payment_id,
            resource_tag,
            window_spent: status.window_spent,
            window_remaining: status.window_remaining,
            timestamp: now,
        }
        .publish(&env);

        Ok(status)
    }

    /// Withdraws tokens from the vault to a CAP-0084 MuxedAddress (owner-only).
    pub fn withdraw(
        env: Env,
        asset: Address,
        to: MuxedAddress,
        amount: i128,
    ) -> Result<i128, VaultError> {
        let owner = require_owner(&env)?;
        owner.require_auth();

        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let contract_addr = env.current_contract_address();
        let token_client = token::Client::new(&env, &asset);
        let balance = token_client.balance(&contract_addr);
        if balance < amount {
            return Err(VaultError::InsufficientVaultBalance);
        }

        let dest = to.address();
        token_client.transfer(&contract_addr, &dest, &amount);
        extend_instance_ttl(&env);

        OwnerWithdrew {
            owner,
            asset,
            to,
            amount,
        }
        .publish(&env);

        Ok(token_client.balance(&contract_addr))
    }

    /// Returns global vault summary metadata.
    pub fn get_summary(env: Env) -> Result<VaultSummary, VaultError> {
        let owner = require_owner(&env)?;
        let paused = is_paused(&env);
        let total_payments = env
            .storage()
            .instance()
            .get(&DataKey::TotalPayments)
            .unwrap_or(0);
        Ok(VaultSummary {
            owner,
            paused,
            total_payments,
        })
    }

    /// Returns the stored spending policy for an agent.
    pub fn get_policy(env: Env, agent: Address) -> Result<AgentPolicy, VaultError> {
        require_initialized(&env)?;
        env.storage()
            .persistent()
            .get(&DataKey::Policy(agent))
            .ok_or(VaultError::AgentNotFound)
    }

    /// Returns live budget metrics for an agent, factoring in rolling window rollover.
    pub fn get_budget_status(env: Env, agent: Address) -> Result<BudgetStatus, VaultError> {
        require_initialized(&env)?;
        let (policy, usage) = load_agent_state(&env, &agent)?;
        let now = env.ledger().timestamp();
        Ok(build_budget_status(&policy, &usage, now))
    }

    /// Returns the vault's token balance for a given Stellar Asset Contract.
    pub fn get_vault_balance(env: Env, asset: Address) -> i128 {
        let token_client = token::Client::new(&env, &asset);
        token_client.balance(&env.current_contract_address())
    }

    /// Returns cumulative volume processed by this vault for a given asset.
    pub fn get_total_volume(env: Env, asset: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalVolume(asset))
            .unwrap_or(0)
    }

    /// Dry-run preflight simulation of a prospective payment without mutating state.
    pub fn check_payment(
        env: Env,
        agent: Address,
        asset: Address,
        merchant: Address,
        amount: i128,
    ) -> Result<BudgetStatus, VaultError> {
        require_initialized(&env)?;
        if is_paused(&env) {
            return Err(VaultError::VaultPaused);
        }
        if amount <= 0 {
            return Err(VaultError::InvalidAmount);
        }

        let (policy, mut usage) = load_agent_state(&env, &agent)?;
        let now = env.ledger().timestamp();

        validate_payment_against_policy(&env, &policy, &usage, &asset, &merchant, amount, now)?;

        if usage.window_start == 0 || now >= usage.window_start.saturating_add(policy.window_seconds)
        {
            usage.window_start = now;
            usage.window_spent = 0;
        }
        usage.window_spent = usage
            .window_spent
            .checked_add(amount)
            .ok_or(VaultError::ExceedsWindowLimit)?;
        usage.tx_count = usage.tx_count.saturating_add(1);
        usage.lifetime_spent = usage.lifetime_spent.saturating_add(amount);

        let token_client = token::Client::new(&env, &asset);
        if token_client.balance(&env.current_contract_address()) < amount {
            return Err(VaultError::InsufficientVaultBalance);
        }

        Ok(build_budget_status(&policy, &usage, now))
    }
}

fn require_initialized(env: &Env) -> Result<(), VaultError> {
    if !env.storage().instance().has(&DataKey::Owner) {
        return Err(VaultError::NotInitialized);
    }
    Ok(())
}

fn require_owner(env: &Env) -> Result<Address, VaultError> {
    env.storage()
        .instance()
        .get(&DataKey::Owner)
        .ok_or(VaultError::NotInitialized)
}

fn is_paused(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
}

fn load_agent_state(env: &Env, agent: &Address) -> Result<(AgentPolicy, AgentUsage), VaultError> {
    let policy: AgentPolicy = env
        .storage()
        .persistent()
        .get(&DataKey::Policy(agent.clone()))
        .ok_or(VaultError::AgentNotFound)?;

    let usage: AgentUsage = env
        .storage()
        .persistent()
        .get(&DataKey::Usage(agent.clone()))
        .unwrap_or(AgentUsage {
            window_start: 0,
            window_spent: 0,
            tx_count: 0,
            lifetime_spent: 0,
            last_payment_at: 0,
        });

    Ok((policy, usage))
}

fn validate_payment_against_policy(
    _env: &Env,
    policy: &AgentPolicy,
    usage: &AgentUsage,
    asset: &Address,
    merchant: &Address,
    amount: i128,
    now: u64,
) -> Result<(), VaultError> {
    if !policy.active {
        return Err(VaultError::AgentInactive);
    }
    if policy.expires_at > 0 && now > policy.expires_at {
        return Err(VaultError::SessionExpired);
    }
    if !policy.allowed_assets.contains(asset) {
        return Err(VaultError::AssetNotAllowed);
    }
    if !policy.allow_any_merchant && !policy.allowed_merchants.contains(merchant) {
        return Err(VaultError::MerchantNotAllowed);
    }
    if amount > policy.per_tx_limit {
        return Err(VaultError::ExceedsPerTxLimit);
    }

    let current_spent =
        if usage.window_start == 0 || now >= usage.window_start.saturating_add(policy.window_seconds)
        {
            0
        } else {
            usage.window_spent
        };

    let projected_spent = current_spent
        .checked_add(amount)
        .ok_or(VaultError::ExceedsWindowLimit)?;
    if projected_spent > policy.window_limit {
        return Err(VaultError::ExceedsWindowLimit);
    }

    Ok(())
}

fn build_budget_status(policy: &AgentPolicy, usage: &AgentUsage, now: u64) -> BudgetStatus {
    let expired = policy.expires_at > 0 && now > policy.expires_at;
    let rolled_over =
        usage.window_start == 0 || now >= usage.window_start.saturating_add(policy.window_seconds);

    let window_spent = if rolled_over { 0 } else { usage.window_spent };
    let window_remaining = (policy.window_limit - window_spent).max(0);
    let window_resets_at = if rolled_over {
        if usage.window_start == 0 {
            0
        } else {
            now.saturating_add(policy.window_seconds)
        }
    } else {
        usage.window_start.saturating_add(policy.window_seconds)
    };

    BudgetStatus {
        active: policy.active,
        expired,
        per_tx_limit: policy.per_tx_limit,
        window_limit: policy.window_limit,
        window_spent,
        window_remaining,
        window_resets_at,
        tx_count: usage.tx_count,
        lifetime_spent: usage.lifetime_spent,
    }
}

fn extend_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
}

fn extend_persistent_ttl(env: &Env, key: &DataKey) {
    if env.storage().persistent().has(key) {
        env.storage()
            .persistent()
            .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND);
    }
}

#[cfg(test)]
mod test;
