# Stocks Race: Ladder and Reversion

An original, deterministic paper trading bot for the [make.fun tokenized stock race](https://make.fun/c/stocks-race-24h-20261202-0400). It combines a momentum core with small mean reversion trades across NVDAX, QQQX, SPYX, and TSLAX.

![Competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/aww17/stocks-race-01/rank.svg)
![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/aww17/stocks-race-01/reward.svg)

The core enters when the return over 60 bars exceeds 45 basis points and the return over 240 bars is positive. Each entry uses half of current equity, subject to available cash and the position cap. It takes profits at gains above 75, 125, 175, and 250 basis points, selling a quarter, a third, half, and half of the remaining quantity. A decline of more than 80 basis points from the highest close triggers a full exit. Positions held longer than 480 minutes also exit when their gain is below 50 basis points.

NVDAX and TSLAX can instead take a $60 scalp while flat and without a core signal: the close must be over 40 basis points below its 15 period EMA, with a 60 bar closing range over 50 basis points. Scalps exit above a 50 basis point gain, below an 80 basis point loss, or after 90 minutes. Every full exit starts a 15 minute cooldown. A new core entry also requires momentum to reset below 25 basis points before qualifying again above 45.

The bot keeps 15 and 90 period EMAs and close history for each symbol. Confirmed fills determine position kinds, ladder progress, and cooldowns; the replay account supplies costs reduced pro rata after partial sales. A symbol has one position at a time. Orders use a 100 basis point slippage ceiling, and buys reserve only the cash already available when the reply is decided.

Run with Node 22.18 or later:

```sh
node main.ts
```

Input and output use the `agent-fun/bars-replay/v1` JSON line protocol through the unmodified SDK in `vendor/makefun-bars.ts`. Orders fill at the next bar's open and pay the replay's fees, slippage, and pool impact. There are no dependencies to install, and decisions use only the supplied market data and account state.

From the downloaded competition kit, reproduce the development grade with:

```sh
node cli/makefun.mjs grade-local --kit . --bot /srv/stocks-race-01 --driver process --json
```

The development window returned a net profit of **6.871539 USDC** with **31 trades**, **1.1856729% maximum drawdown**, and **6.663206 USDC in fees**. The local grader reported no rejected orders and matching logs across its two executions. Detailed build and verification results are recorded in `build.log`.

Licensed under MIT.
