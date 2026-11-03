/* ═══════════════════════════════════════════════════════════════
 * transfer.js — Universal Transfer tab (NEAR Intents only)
 *
 * One FLO private key → addresses on Ethereum / BSC / Tron.
 * Balances, source-gas readiness, and a live NEAR Intents quote.
 * No key ever leaves the page.
 *
 * Rail: NEAR Intents (Allbridge Core's /near-intents/* endpoints).
 *   POST /near-intents/quote   {sourceChainId, sourceToken, destinationChainId,
 *                               destinationToken, amount(atomic), swapType}
 *   POST /near-intents/deposit {…, recipient, refundTo} → one-shot deposit address
 *   POST /near-intents/deposit/submit
 *   GET  /chain/{chainSymbol}/{txid}
 *
 * OFT was removed on request — NEAR Intents is the single rail.
 * ═══════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const CHAINS = {
    ethereum: {
      key: 'ethereum',
      name: 'Ethereum',
      kind: 'evm',
      symbol: 'ETH',
      chainId: 1,
      rpc: 'https://ethereum-rpc.publicnode.com',
      usdt: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      decimals: 6,
      gasUnits: 65000, // plain ERC-20 transfer to the deposit address
      explorer: 'https://etherscan.io/address/',
    },
    bsc: {
      key: 'bsc',
      name: 'BNB Chain',
      kind: 'evm',
      symbol: 'BNB',
      chainId: 2,
      rpc: 'https://bsc-rpc.publicnode.com',
      usdt: '0x55d398326f99059fF775485246999027B3197955',
      decimals: 18,
      gasUnits: 65000,
      explorer: 'https://bscscan.com/address/',
    },
    tron: {
      key: 'tron',
      name: 'Tron',
      kind: 'tron',
      symbol: 'TRX',
      chainId: 3,
      rpc: 'https://tron-rpc.publicnode.com',
      usdt: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      decimals: 6,
      gasUnits: 0,
      explorer: 'https://tronscan.org/#/address/',
    },
  };

  const ALLBRIDGE = 'https://api.core.allbridge.io';
  const proxy = () => (window.EXCHANGE_CONFIG?.allbridgeProxy || '').replace(/\/$/, '');
  const FALLBACK_USD = { ETH: 2300, BNB: 700, TRX: 0.32 };
  const TRON_GAS_UNITS_TRX = 35;

  let state = {
    derived: null,
    balances: {},
    prices: {},
    quote: null,
    seq: 0,
    selectedChain: 'ethereum', // which chain card is open (ERC-20 / BEP-20 / TRC-20)
  };

  // ─── helpers ───
  const el = (id) => document.getElementById(id);
  const fmt = (n, d = 6) =>
    Number(n).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: d });

  function notify(msg, type = 'info') {
    if (typeof window.showNotification === 'function') window.showNotification(msg, type);
    else console.log('[transfer]', msg);
  }

  /** "12.3456" + 6 decimals → 12345600n */
  function toAtomic(human, decimals) {
    const s = String(human).trim();
    if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') return 0n;
    const [i, f = ''] = s.split('.');
    const frac = (f + '0'.repeat(decimals)).slice(0, decimals);
    return BigInt(i || '0') * 10n ** BigInt(decimals) + BigInt(frac || '0');
  }

  async function ab(path, opts) {
    const base = proxy() || ALLBRIDGE;
    const res = await fetch(base + path, {
      ...(opts || {}),
      headers: { Accept: 'application/json', ...((opts && opts.headers) || {}) },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(
        Array.isArray(body.message) ? body.message.join(', ') : body.message || `Allbridge ${res.status}`
      );
      err.status = res.status;
      err.code = body.code;
      err.minUsd = body.minAmountUsd ? Number(body.minAmountUsd) : null;
      err.minAmount = body.minAmount ? String(body.minAmount) : null;
      throw err;
    }
    return body;
  }

  // ─── prices (for showing gas in USD) ───
  async function loadPrices() {
    try {
      const info = await ab('/token-info?filter=all');
      const pick = (sym) => {
        const t = (info[sym]?.tokens || []).find((x) => x.isNative);
        return t?.usdPrice ? Number(t.usdPrice) : null;
      };
      state.prices = {
        ETH: pick('ETH') ?? FALLBACK_USD.ETH,
        BNB: pick('BSC') ?? FALLBACK_USD.BNB,
        TRX: pick('TRX') ?? FALLBACK_USD.TRX,
      };
    } catch {
      state.prices = { ...FALLBACK_USD };
    }
  }

  // ─── balances ───
  async function rpc(chain, method, params) {
    const res = await fetch(chain.rpc, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(12000),
    });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || 'rpc error');
    return j.result;
  }

  const pad32 = (addr) => addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');

  async function readEvm(chain, address) {
    const [usdtHex, nativeHex, gasHex, block, tipHex] = await Promise.all([
      rpc(chain, 'eth_call', [{ to: chain.usdt, data: '0x70a08231' + pad32(address) }, 'latest']),
      rpc(chain, 'eth_getBalance', [address, 'latest']),
      rpc(chain, 'eth_gasPrice', []),
      rpc(chain, 'eth_getBlockByNumber', ['latest', false]).catch(() => null),
      rpc(chain, 'eth_maxPriorityFeePerGas', []).catch(() => '0x0'),
    ]);

    const gasPriceWei = BigInt(gasHex || '0x0');
    const baseFee = BigInt((block && block.baseFeePerGas) || '0x0');
    const tip = BigInt(tipHex || '0x0');

    // A transaction is SUBMITTED with maxFeePerGas = 2*baseFee + tip, and that
    // is what the balance is checked against — using eth_gasPrice alone halves
    // the real requirement and makes an unaffordable transfer look fine.
    const maxFeeWei = baseFee > 0n ? baseFee * 2n + tip : gasPriceWei;

    return {
      usdt: Number(BigInt(usdtHex || '0x0')) / 10 ** chain.decimals,
      native: Number(BigInt(nativeHex || '0x0')) / 1e18,
      gasPriceWei,
      maxFeeWei,
    };
  }

  /** POST to the Tron wallet API with a timeout and a fallback host. */
  async function tronPost(path, body) {
    const hosts = [CHAINS.tron.rpc, 'https://api.trongrid.io'];
    let lastErr;
    for (const host of hosts) {
      try {
        const res = await fetch(host + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        lastErr = e;
        console.warn('[transfer] tron host failed:', host, e.message);
      }
    }
    throw lastErr || new Error('Tron RPC unreachable');
  }

  /**
   * Tron has no "token balance" field on the account object — a TRC-20-only
   * address (zero TRX) can come back as an EMPTY account even though it holds
   * USDT. Ask the USDT contract directly with balanceOf(), which is what
   * wallets do. Reads TRX separately for the fee check.
   */
  async function readTron(address) {
    const hex20 = TransferCrypto.tronAddressToHex20(address);

    const j = await tronPost('/wallet/triggerconstantcontract', {
      owner_address: address,
      contract_address: CHAINS.tron.usdt,
      function_selector: 'balanceOf(address)',
      parameter: '0'.repeat(24) + hex20,
      visible: true,
    });
    if (!j.result || j.result.result !== true) throw new Error('balanceOf failed');

    const raw = (j.constant_result || ['0'])[0] || '0';
    const usdt = Number(BigInt('0x' + raw)) / 1e6;

    let native = 0;
    try {
      const acc = await tronPost('/wallet/getaccount', { address, visible: true });
      native = Number(acc.balance || 0) / 1e6;
    } catch {
      /* treat unreadable TRX as zero — the fee warning will still show */
    }

    return { usdt, native };
  }

  async function readBalances(d) {
    const jobs = [
      ['ethereum', () => readEvm(CHAINS.ethereum, d.evmAddress)],
      ['bsc', () => readEvm(CHAINS.bsc, d.evmAddress)],
      ['tron', () => readTron(d.tronAddress)],
    ];
    const out = {};
    await Promise.all(
      jobs.map(async ([key, fn]) => {
        try {
          out[key] = await fn();
        } catch (e) {
          console.warn('[transfer] balance read failed:', key, e.message);
          // Record the failure so the card can say so instead of spinning.
          out[key] = { error: e.message || 'read failed' };
        }
      })
    );
    return out;
  }

  /** Gas the user needs on the source chain to submit the transfer. */
  function gasNeeded(chainKey) {
    const chain = CHAINS[chainKey];
    const b = state.balances[chainKey] || {};
    const price = state.prices[chain.symbol] || FALLBACK_USD[chain.symbol] || 0;

    if (chain.kind === 'tron') {
      return { native: TRON_GAS_UNITS_TRX, usd: TRON_GAS_UNITS_TRX * price };
    }
    const feeWei = b.maxFeeWei || b.gasPriceWei;
    if (!feeWei) return { native: 0, usd: 0 };
    const native = Number(feeWei * BigInt(chain.gasUnits)) / 1e18;
    return { native, usd: native * price };
  }

  // ─── rendering ───
  function chainRow(chainKey) {
    const chain = CHAINS[chainKey];
    const b = state.balances[chainKey];
    const addr = chainKey === 'tron' ? state.derived.tronAddress : state.derived.evmAddress;
    const isSource = el('tr-from')?.value === chainKey;
    const gas = gasNeeded(chainKey);

    // Only claim "no gas" when we actually read the account.
    let gasNote = '';
    if (b && b.native === 0) {
      gasNote = `<div class="form-text" style="color:var(--error)"><i class="fas fa-exclamation-triangle"></i> No ${chain.symbol} — cannot pay the network fee</div>`;
    } else if (b && isSource && gas.native > 0 && b.native < gas.native) {
      gasNote = `<div class="form-text" style="color:var(--warning)"><i class="fas fa-exclamation-triangle"></i> Need ~${fmt(gas.native, 6)} ${chain.symbol} (~$${fmt(gas.usd, 2)}) for fees</div>`;
    }

    return `
      <div class="blockchain-section">
        <div class="blockchain-header">
          <h4>${chain.name}</h4>
        </div>
        <div class="detail-row">
          <label>Address</label>
          <div class="detail-value-wrapper">
            <code class="detail-value">${addr}</code>
            <button class="input-action-btn clear-btn" onclick="TransferUI.copy('${addr}')">
              <i class="fa-regular fa-copy"></i>
            </button>
          </div>
        </div>
        <div class="detail-row" style="margin-bottom:.75rem">
          <label>Available balance</label>
          <span class="detail-value">${
            !b
              ? '<i class="fas fa-spinner fa-spin"></i> reading…'
              : b.error
              ? `<span style="color:var(--warning)">couldn't read balance
                   <a href="#" onclick="TransferUI.refresh();return false;">retry</a></span>`
              : `${fmt(b.usdt, 6)} USDT`
          }</span>
        </div>
        <div class="detail-row" style="margin-bottom:0">
          <label>${chain.symbol} balance</label>
          <span class="detail-value">${
            !b
              ? '<i class="fas fa-spinner fa-spin"></i>'
              : b.error
              ? '—'
              : `${fmt(b.native, 6)} ${chain.symbol}`
          }</span>
          ${gasNote}
        </div>
      </div>`;
  }

  function renderWallets() {
    if (!state.derived) return;
    const box = el('tr-wallet-list');
    // Only the selected network is shown — ERC-20 / BEP-20 / TRC-20 tab.
    if (box) box.innerHTML = chainRow(state.selectedChain);
    const flo = el('tr-flo-id');
    if (flo) flo.textContent = state.derived.floId;

    // keep the tab pills in sync
    document.querySelectorAll('[data-tr-chain]').forEach((b) => {
      b.classList.toggle('active', b.dataset.trChain === state.selectedChain);
    });
  }

  /** Switch the visible network card and line up the From selector with it. */
  function selectChain(chainKey) {
    if (!CHAINS[chainKey]) return;
    state.selectedChain = chainKey;

    const fromSel = el('tr-from');
    if (fromSel && fromSel.value !== chainKey) {
      fromSel.value = chainKey;
      const toSel = el('tr-to');
      if (toSel && toSel.value === chainKey) {
        toSel.value = chainKey === 'ethereum' ? 'tron' : 'ethereum';
      }
      closeModal();
      refreshQuote();
    }

    renderWallets();
    updateSendButton();
    if (state.derived) syncBalances();
  }

  /** Background balance re-read (replaces the old Refresh button). */
  async function syncBalances() {
    if (!state.derived) return;
    try {
      state.balances = await readBalances(state.derived);
      renderWallets();
      updateSendButton();
    } catch (e) {
      console.warn('[transfer] balance sync failed:', e.message);
    }
  }

  function renderRecipientHint() {
    const to = el('tr-to')?.value;
    const hint = el('tr-recipient-hint');
    const v = el('tr-recipient')?.value.trim();
    if (!hint) return;
    if (!v) {
      hint.textContent = to === 'tron' ? 'Paste a Tron address (T…)' : 'Paste an EVM address (0x…)';
      hint.style.color = '';
      return;
    }
    const ok = to === 'tron' ? TransferCrypto.isTronAddress(v) : TransferCrypto.isEvmAddress(v);
    hint.textContent = ok ? 'Address looks valid' : 'That is not a valid address for this chain';
    hint.style.color = ok ? 'var(--success)' : 'var(--error)';
  }

  // ─── quote ───
  async function refreshQuote() {
    const box = el('tr-quote');
    if (!box) return;

    const from = el('tr-from').value;
    const to = el('tr-to').value;
    const amount = parseFloat(el('tr-amount').value);

    if (from === to) {
      state.quote = null;
      box.innerHTML = '<span style="color:var(--warning)">Pick two different chains.</span>';
      renderWallets();
      updateSendButton();
      return;
    }
    if (!(amount > 0)) {
      state.quote = null;
      box.innerHTML = '<div class="form-text">Enter an amount for a NEAR Intents quote.</div>';
      renderWallets();
      updateSendButton();
      return;
    }

    const seq = ++state.seq;
    box.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Getting quote…';

    const src = CHAINS[from];
    const dst = CHAINS[to];

    try {
      const q = await ab('/near-intents/quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceChainId: src.chainId,
          sourceToken: src.usdt,
          destinationChainId: dst.chainId,
          destinationToken: dst.usdt,
          amount: toAtomic(amount, src.decimals).toString(),
          swapType: 'EXACT_INPUT',
        }),
      });
      if (seq !== state.seq) return;

      const amountIn = Number(q.amountIn) / 10 ** src.decimals;
      const amountOut = Number(q.amountOut) / 10 ** dst.decimals;
      const minOut = Number(q.minAmountOut) / 10 ** dst.decimals;
      const fee = Number(q.fee || 0) / 10 ** src.decimals;

      state.quote = { from, to, amountIn, amountOut, minOut, fee, eta: q.timeEstimate, usdIn: q.amountInUsd, usdOut: q.amountOutUsd };

      const b = state.balances[from] || { usdt: 0, native: 0 };
      const gas = gasNeeded(from);
      const warnings = [];
      if (amountIn > b.usdt) warnings.push(`Above your ${fmt(b.usdt, 6)} USDT balance`);
      if (b.native < gas.native) warnings.push(`Not enough ${src.symbol} for network fees`);

      // Keep the page quiet — the full breakdown lives in the confirmation popup.
      box.innerHTML = warnings.length
        ? `<div class="form-text" style="color:var(--error)"><i class="fas fa-exclamation-triangle"></i> ${warnings.join(' · ')}</div>`
        : `<div class="form-text">You receive ≈ <strong>${fmt(amountOut, 6)} USDT</strong> · ~${Math.max(1, Math.round((q.timeEstimate || 0) / 60))} min</div>`;

      renderWallets();
      updateSendButton();
    } catch (e) {
      if (seq !== state.seq) return;
      state.quote = null;

      let msg = e.message;
      if (e.code === 'AMOUNT_TOO_LOW') {
        // minAmount is in source atomic units; minAmountUsd is rounded down.
        const exact = e.minAmount ? Number(e.minAmount) / 10 ** src.decimals : null;
        msg = exact
          ? `Minimum for this route is ${fmt(exact, 6)} USDT — try a larger amount`
          : `Minimum for this route is $${fmt(e.minUsd || 0, 0)} — try a larger amount`;
      } else if (e.code === 'NO_LIQUIDITY') {
        msg = 'No liquidity right now for this pair — try later or a smaller amount';
      }
      box.innerHTML = `<span style="color:var(--warning)">${msg}</span>`;
      renderWallets();
      updateSendButton();
    }
  }

  function validationError() {
    const from = el('tr-from')?.value;
    const to = el('tr-to')?.value;
    const amount = parseFloat(el('tr-amount')?.value);
    const recipient = el('tr-recipient')?.value.trim() || '';
    const b = state.balances[from] || { usdt: 0, native: 0 };

    if (!state.derived) return 'Enter your FLO private key first';
    if (from === to) return 'Choose two different chains';
    if (!(amount > 0)) return 'Enter an amount';
    if (!state.quote) return 'Waiting for a quote';
    if (state.quote.amountIn > b.usdt) return `You only have ${fmt(b.usdt, 6)} USDT on ${CHAINS[from].name}`;

    const gas = gasNeeded(from);
    if (b.native < gas.native) {
      return `Not enough ${CHAINS[from].symbol} for fees (need ~${fmt(gas.native, 6)})`;
    }
    if (!recipient) return 'Paste the recipient address';
    if (to === 'tron' && !TransferCrypto.isTronAddress(recipient)) return 'Invalid Tron address';
    if (to !== 'tron' && !TransferCrypto.isEvmAddress(recipient)) return 'Invalid EVM address';
    return '';
  }

  function updateSendButton() {
    const btn = el('tr-send-btn');
    const why = el('tr-send-reason');
    if (!btn) return false;
    const err = validationError();
    btn.disabled = !!err;
    if (why) why.textContent = err || '';
    return !err;
  }

  // ─── actions ───
  async function onKeyEntered() {
    const key = el('tr-privkey').value.trim();
    const wallets = el('tr-wallets');
    const form = el('tr-transfer-form');

    if (!key) {
      state.derived = null;
      state.balances = {};
      state.quote = null;
      if (wallets) wallets.style.display = 'none';
      if (form) form.style.display = 'none';
      return;
    }

    let d;
    try {
      d = TransferCrypto.derive(key);
    } catch {
      state.derived = null;
      if (wallets) wallets.style.display = 'none';
      if (form) form.style.display = 'none';
      notify('That does not look like a valid FLO private key', 'error');
      return;
    }

    state.derived = d;
    if (wallets) wallets.style.display = 'block';
    if (form) form.style.display = 'block';
    const flo = el('tr-flo-id');
    if (flo) flo.textContent = d.floId;

    state.balances = {};
    renderWallets();
    await loadPrices();
    state.balances = await readBalances(d);
    renderWallets();
    refreshQuote();
  }

  /**
   * Copy raw TEXT. Note the app's own copyToClipboard(elementId) takes an
   * element id, not a string — calling it with an address is what made the
   * button appear dead (getElementById returned null and threw).
   */
  async function copy(text) {
    const value = String(text || '');
    if (!value) return;

    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
      } else {
        // file:// or plain http — clipboard API is unavailable.
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, value.length);
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (!ok) throw new Error('copy not permitted');
      }
      notify('Copied!', 'success');
    } catch (e) {
      console.warn('[transfer] copy failed:', e.message);
      notify('Could not copy automatically — select the address and copy manually', 'error');
    }
  }

  /**
   * Pre-flight gas check. Without this, ethers fails at signing time with
   * "insufficient funds for intrinsic transaction cost" — which reads like a
   * balance problem when the user actually has the USDT but no ETH for gas.
   */
  async function ensureGasForTransfer(src, amountAtomic) {
    if (src.kind !== 'evm' || typeof ethers === 'undefined') return { ok: true };
    try {
      const pk = TransferCrypto.toPrivateKeyHex(el('tr-privkey').value.trim());
      const provider = new ethers.JsonRpcProvider(src.rpc);
      const wallet = new ethers.Wallet('0x' + pk, provider);

      const iface = new ethers.Interface([
        'function transfer(address to, uint256 amount) returns (bool)',
      ]);
      const data = iface.encodeFunctionData('transfer', [
        '0x000000000000000000000000000000000000dEaD',
        amountAtomic,
      ]);

      const [gasLimit, feeData, balance] = await Promise.all([
        provider.estimateGas({ from: wallet.address, to: src.usdt, data }),
        provider.getFeeData(),
        provider.getBalance(wallet.address),
      ]);

      const maxFee = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
      const cost = gasLimit * maxFee;
      return {
        ok: balance >= cost,
        have: Number(ethers.formatEther(balance)),
        need: Number(ethers.formatEther(cost)),
        symbol: src.symbol,
      };
    } catch (e) {
      // Estimation can fail for unrelated reasons (RPC, contract revert).
      // Don't block the flow — the real send will surface the real error.
      console.warn('[transfer] gas preflight skipped:', e.message);
      return { ok: true };
    }
  }

  /**
   * Step 1 — ask NEAR Intents for a one-shot deposit address for this transfer.
   * The response includes ready-made ERC-20 calldata, so nothing is hand-built.
   */
  async function review() {
    if (!updateSendButton()) return;
    const q = state.quote;
    if (!q) return notify('Wait for the quote', 'warning');

    const recipient = el('tr-recipient').value.trim();
    const body = el('tr-modal-body');
    const modal = el('tr-modal');
    if (!body || !modal) return;

    const btn = el('tr-send-btn');
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Creating transfer…';

    try {
      const src = CHAINS[q.from];
      const dst = CHAINS[q.to];

      // Check ETH/BNB for gas BEFORE creating a deposit address.
      const gasCheck = await ensureGasForTransfer(src, toAtomic(q.amountIn, src.decimals));
      if (!gasCheck.ok) {
        notify(
          `Not enough ${src.symbol} for gas — you need about ${gasCheck.need.toFixed(6)} ` +
            `${src.symbol}, you have ${gasCheck.have.toFixed(6)}. Send some ${src.symbol} ` +
            `to this address first, then retry.`,
          'error'
        );
        return;
      }

      const dep = await ab('/near-intents/deposit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceChainId: src.chainId,
          sourceToken: src.usdt,
          destinationChainId: dst.chainId,
          destinationToken: dst.usdt,
          amount: toAtomic(q.amountIn, src.decimals).toString(),
          swapType: 'EXACT_INPUT',
          recipient,                       // where it lands (user's native address)
          refundTo: state.derived.evmAddress, // where a failure returns the money
        }),
      });

      state.deposit = dep;

      const out = Number(dep.amountOut) / 10 ** dst.decimals;
      const minOut = Number(dep.minAmountOut) / 10 ** dst.decimals;
      const fee = Number(dep.fee || 0) / 10 ** src.decimals;
      const gas = gasNeeded(q.from);
      const deadline = dep.deadline ? new Date(dep.deadline).toLocaleString() : '—';
      const canSign = src.kind === 'evm';
      const cost = q.amountIn - out;

      body.innerHTML = `
        <div class="confirm-row">
          <span class="confirm-label">You send:</span>
          <span class="confirm-value">${fmt(q.amountIn, 6)} USDT · ${src.name}</span>
        </div>
        <div class="confirm-row highlight">
          <span class="confirm-label">Total cost:</span>
          <span class="confirm-value">${fmt(cost, 6)} USDT (${((cost / q.amountIn) * 100).toFixed(2)}%)</span>
        </div>
        <div class="confirm-row">
          <span class="confirm-label">of which solver fee:</span>
          <span class="confirm-value">${fmt(fee, 6)} USDT</span>
        </div>
        <div class="confirm-row">
          <span class="confirm-label">You receive:</span>
          <span class="confirm-value">${fmt(out, 6)} USDT · ${dst.name}</span>
        </div>
        <div class="confirm-row">
          <span class="confirm-label">Minimum received:</span>
          <span class="confirm-value">${fmt(minOut, 6)} USDT</span>
        </div>
        <div class="confirm-row">
          <span class="confirm-label">Estimated time:</span>
          <span class="confirm-value">~${Math.max(1, Math.round((dep.timeEstimate || 0) / 60))} min</span>
        </div>
        <div class="confirm-row fee-row">
          <span class="confirm-label">Network Fee:</span>
          <span class="confirm-value fee">~${fmt(gas.native, 6)} ${src.symbol} (~$${fmt(gas.usd, 2)})</span>
        </div>
        <div class="confirm-row">
          <span class="confirm-label">Rail:</span>
          <span class="confirm-value">NEAR Intents</span>
        </div>
        <div class="confirm-divider"></div>
        <div class="form-text">
          Send exactly ${fmt(q.amountIn, 6)} USDT to this deposit address before ${deadline}:
        </div>
        <code class="detail-value" style="display:block;word-break:break-all;cursor:pointer;margin-top:.25rem"
              title="Tap to copy"
              onclick="TransferUI.copy('${dep.depositAddress}')">${dep.depositAddress}</code>
        ${
          canSign
            ? ''
            : `<div class="form-text" style="color:var(--warning);margin-top:.5rem">
                 Sending from ${src.name} needs Tron signing, which is not wired yet.
               </div>`
        }`;

      const sendBtn = el('tr-modal-send');
      if (sendBtn) {
        sendBtn.style.display = canSign ? '' : 'none';
        sendBtn.innerHTML = '<i class="fa-solid fa-check"></i> Sign &amp; Send';
        sendBtn.disabled = false;
      }
      modal.style.display = 'flex';
    } catch (e) {
      notify(e.message || 'Could not create the transfer', 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
      updateSendButton();
    }
  }

  /** Replace the modal body with a single status line (used during signing). */
  function modalStatus(msg, color, spinner) {
    const body = el('tr-modal-body');
    if (body) {
      body.innerHTML = `
        <div style="text-align:center;padding:1.5rem 0;color:${color || 'var(--text-secondary)'}">
          ${spinner ? '<i class="fas fa-spinner fa-spin" style="font-size:1.5rem;display:block;margin-bottom:.75rem"></i>' : ''}
          <div>${msg}</div>
        </div>`;
    }
    console.log('[transfer]', msg);
  }

  function closeModal() {
    const modal = el('tr-modal');
    if (modal) modal.style.display = 'none';
  }

  /** Step 2 — sign the prepared ERC-20 transfer, broadcast, then tell NEAR Intents. */
  async function sign() {
    const dep = state.deposit;
    const q = state.quote;
    const say = (msg, color, spinner) => modalStatus(msg, color, spinner);

    if (!dep || !q) return notify('Create the transfer first', 'warning');
    if (typeof ethers === 'undefined') return notify('Signer library did not load', 'error');

    const src = CHAINS[q.from];
    if (src.kind !== 'evm') return notify('Only EVM sources can sign right now', 'warning');

    const sendBtn = el('tr-modal-send');
    if (sendBtn) sendBtn.disabled = true;

    let wallet;
    try {
      const pk = TransferCrypto.toPrivateKeyHex(el('tr-privkey').value.trim());
      const provider = new ethers.JsonRpcProvider(src.rpc);
      wallet = new ethers.Wallet('0x' + pk, provider);
    } catch (e) {
      return say('Could not unlock the key: ' + e.message, 'var(--error)');
    }

    try {
      say('Waiting for your signature…', null, true);
      const tx = await wallet.sendTransaction({
        to: dep.tx.contractAddress,
        data: dep.tx.tx,        // pre-encoded transfer(depositAddress, amount)
        value: 0n,
      });
      say(`Sent ${tx.hash.slice(0, 18)}… — waiting for confirmation`, null, true);

      // Public RPCs sometimes gate receipts; don't block the flow on it.
      try {
        await tx.wait(1);
        say('Confirmed. Informing NEAR Intents…', null, true);
      } catch {
        say('Broadcast. Informing NEAR Intents…', null, true);
      }

      await ab('/near-intents/deposit/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ depositAddress: dep.depositAddress, txId: tx.hash }),
      });

      say('Submitted — tracking delivery…', null, true);
      trackTransfer(src, tx.hash, dep.depositAddress);
    } catch (e) {
      const raw = e.shortMessage || e.message || 'unknown error';
      const msg =
        e.code === 'INSUFFICIENT_FUNDS' || /intrinsic transaction cost/i.test(raw)
          ? `Not enough ${src.symbol} to pay the network fee. Send some ${src.symbol} to this ` +
            `address and retry — the USDT is untouched.`
          : raw;
      say('Failed: ' + msg, 'var(--error)');
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  /** Step 3 — poll NEAR Intents for the real state of this deposit. */
  async function trackTransfer(src, txid, depositAddress) {
    const started = Date.now();
    for (let i = 0; i < 60; i++) {
      try {
        // 1Click is the authoritative source for a NEAR Intents deposit.
        // Allbridge's /chain/{sym}/{txid} carries NO status field — only a
        // `receive` object once the payout exists — so it can never drive the UI.
        const r = await fetch(
          `https://1click.chaindefuser.com/v0/status?depositAddress=${depositAddress}`
        );
        if (r.ok) {
          const s = await r.json();
          const st = String(s.status || '').toUpperCase();
          const d = s.swapDetails || {};

          if (st === 'SUCCESS') {
            const got = d.amountOutFormatted
              ? `${Number(d.amountOutFormatted).toFixed(6)} USDT`
              : 'your USDT';
            const destTx = (d.destinationChainTxHashes || [])[0];
            const hash = destTx && (destTx.hash || destTx);
            const dst = CHAINS[state.quote?.to || 'tron'] || CHAINS.tron;
            const explorerBase =
              dst.key === 'tron'
                ? 'https://tronscan.org/#/transaction/'
                : dst.key === 'bsc'
                ? 'https://bscscan.com/tx/'
                : 'https://etherscan.io/tx/';

            showTransferSuccess({
              amount: got,
              to: el('tr-recipient')?.value.trim() || '',
              chainName: dst.name,
              txHash: hash,
              explorerUrl: hash ? explorerBase + hash : null,
              explorerLabel: `View on ${dst.key === 'tron' ? 'Tronscan' : dst.key === 'bsc' ? 'BscScan' : 'Etherscan'}`,
            });
            finishModal();
            return;
          }

          if (st === 'FAILED' || st === 'REFUNDED' || d.refundReason) {
            modalStatus(
              `Transfer ${st ? st.toLowerCase() : 'refunded'}${d.refundReason ? ': ' + d.refundReason : ''}`,
              'var(--error)'
            );
            finishModal();
            return;
          }

          const label =
            st === 'PENDING_DEPOSIT'
              ? 'Waiting for your deposit…'
              : 'Bridging — waiting for Tron…';
          const mins = Math.floor((Date.now() - started) / 60000);
          modalStatus(`${label}${mins ? ` (${mins} min)` : ''}`, null, true);
        }
      } catch {
        /* transient — keep polling */
      }
      await new Promise((res) => setTimeout(res, 10_000));
    }
    modalStatus(
      'Still pending — this can take a few more minutes. The USDT will arrive at the Tron address.',
      'var(--warning)'
    );
    finishModal();
  }

  /** Once settled there is nothing left to sign — turn the action into Done. */
  function finishModal() {
    const b = el('tr-modal-send');
    if (b) {
      b.innerHTML = '<i class="fa-solid fa-check"></i> Done';
      b.disabled = false;
      b.onclick = (e) => {
        if (e) e.preventDefault();
        closeModal();
      };
    }
    state.deposit = null;
  }

  /** Success screen — same treatment as the Send tab's success modal. */
  function showTransferSuccess({ amount, to, chainName, txHash, explorerUrl, explorerLabel }) {
    closeModal();

    const body = el('tr-success-body');
    if (body) {
      body.innerHTML = `
        <div class="success-row">
          <span class="success-label">Amount Received:</span>
          <span class="success-value">${amount}</span>
        </div>
        ${to ? `<div class="success-row">
          <span class="success-label">To:</span>
          <span class="success-value" style="word-break:break-all">${to}</span>
        </div>` : ''}
        <div class="success-row">
          <span class="success-label">Network:</span>
          <span class="success-value">${chainName}</span>
        </div>
        ${txHash ? `<div class="success-row">
          <span class="success-label">Transaction:</span>
          <div class="tx-id-wrapper">
            <code>${txHash}</code>
            <button class="input-action-btn clear-btn" onclick="TransferUI.copy('${txHash}')">
              <i class="fa-regular fa-copy"></i>
            </button>
          </div>
        </div>` : ''}`;
    }

    const ex = el('tr-success-explorer');
    if (ex) {
      if (explorerUrl) {
        ex.style.display = '';
        ex.innerHTML = `<i class="fa-solid fa-external-link-alt"></i> ${explorerLabel || 'View on Explorer'}`;
        ex.onclick = () => window.open(explorerUrl, '_blank', 'noopener');
      } else {
        ex.style.display = 'none';
      }
    }

    const m = el('tr-success-modal');
    if (m) m.style.display = 'flex';
  }

  /**
   * A finished transfer must not linger in the form — the user should come
   * back to an empty amount/recipient with fresh balances, while keeping the
   * key and chain selection so the next transfer is one field away.
   */
  function resetTransferForm() {
    state.quote = null;
    state.deposit = null;

    const amt = el('tr-amount');
    if (amt) amt.value = '';
    const rec = el('tr-recipient');
    if (rec) rec.value = '';
    const quoteBox = el('tr-quote');
    if (quoteBox) quoteBox.innerHTML = '';
    const reason = el('tr-send-reason');
    if (reason) reason.textContent = '';
    const confirmBody = el('tr-modal-body');
    if (confirmBody) confirmBody.innerHTML = '';
    const review = el('tr-review');
    if (review) review.innerHTML = '';

    renderRecipientHint();
    updateSendButton();
    syncBalances();
  }

  function closeSuccess() {
    const m = el('tr-success-modal');
    if (m) m.style.display = 'none';
    resetTransferForm();
  }

  async function refresh() {
    if (!state.derived) return;
    state.balances = {};
    renderWallets();
    await loadPrices();
    state.balances = await readBalances(state.derived);
    renderWallets();
    refreshQuote();
  }

  // ─── wiring ───
  function init() {
    const input = el('tr-privkey');
    if (!input) return;

    let t = null;
    input.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(onKeyEntered, 400);
    });

    ['tr-from', 'tr-to'].forEach((id) =>
      el(id)?.addEventListener('change', () => {
        if (el('tr-from').value === el('tr-to').value) {
          el('tr-to').value = el('tr-from').value === 'ethereum' ? 'tron' : 'ethereum';
        }
        const rv = el('tr-modal');
        if (rv) rv.style.display = 'none';
        state.selectedChain = el('tr-from').value;
        renderWallets();
        renderRecipientHint();
        refreshQuote();
      })
    );

    let a = null;
    el('tr-amount')?.addEventListener('input', () => {
      clearTimeout(a);
      a = setTimeout(refreshQuote, 400);
    });

    el('tr-recipient')?.addEventListener('input', () => {
      renderRecipientHint();
      updateSendButton();
    });

    el('tr-send-btn')?.addEventListener('click', review);
    renderRecipientHint();
  }

  window.TransferUI = { copy, sign, review, refresh, selectChain, closeModal, closeSuccess };
  document.addEventListener('DOMContentLoaded', init);
  if (document.readyState !== 'loading') setTimeout(init, 0);
})();
