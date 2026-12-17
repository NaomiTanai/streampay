// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PathPaymentClaimPanel from "./PathPaymentClaimPanel";
import type { HorizonPathClient } from "@/lib/horizon-paths";
import {
  NATIVE_ASSET,
  PathPaymentError,
  creditAsset,
  parseHorizonBalances,
  type PathQuote,
} from "@/lib/path-payment";
import { describePathPaymentTransaction } from "@/lib/tx-builder/path-payment";

// jsdom installs its own Uint8Array realm; the Stellar SDK's XDR layer
// instanceof-checks byte arrays, so align the global with Node's realm
// (the realm SDK modules load in) before any operation is built.
(globalThis as { Uint8Array: typeof Uint8Array }).Uint8Array =
  Object.getPrototypeOf(Buffer) as typeof Uint8Array;

const RECIPIENT = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
const USDC_ISSUER = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const EURC_ISSUER = "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG";
const USDC = creditAsset("USDC", USDC_ISSUER);
const EURC = creditAsset("EURC", EURC_ISSUER);

/** Fixture quote: 10 XLM -> EURC -> 2.5 USDC at 3.84% estimated impact. */
const fixtureQuote: PathQuote = {
  mode: "strict-send",
  sourceAsset: NATIVE_ASSET,
  sourceAmount: 100_000_000n,
  destAsset: USDC,
  destAmount: 25_000_000n,
  path: [EURC],
  priceImpactBps: 384,
};

function balancesWithTrustline() {
  return parseHorizonBalances({
    balances: [
      { asset_type: "native", balance: "50.0000000" },
      {
        asset_type: "credit_alphanum4",
        asset_code: "USDC",
        asset_issuer: USDC_ISSUER,
        balance: "0.0000000",
        limit: "922337203685.4775807",
        is_authorized: true,
      },
    ],
  });
}

function fakeClient(overrides: Partial<HorizonPathClient> = {}): HorizonPathClient {
  return {
    fetchQuote: vi.fn(async () => fixtureQuote),
    fetchQuoteOrNull: vi.fn(async () => fixtureQuote),
    loadAccountState: vi.fn(async () => ({
      sequence: "42",
      balances: balancesWithTrustline(),
    })),
    submitSignedTransaction: vi.fn(async () => "deadbeef"),
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function render(client: HorizonPathClient, signTransaction = vi.fn(async (xdr: string) => xdr)) {
  await act(async () =>
    root.render(
      <PathPaymentClaimPanel
        address={RECIPIENT}
        signTransaction={signTransaction}
        networkPassphrase={Networks.TESTNET}
        sourceHint={{ native: true }}
        client={client}
      />
    )
  );
  return signTransaction;
}

function setInput(label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    `input[aria-label="${label}"]`
  );
  if (!input) throw new Error(`input ${label} not found`);
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function fillAndFindPath() {
  await act(async () => {
    setInput("Destination asset code", "USDC");
    setInput("Destination asset issuer", USDC_ISSUER);
    setInput("Conversion amount", "10");
  });
  const find = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Find conversion path")
  );
  await act(async () => find!.click());
}

function signButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((entry) =>
    entry.textContent?.includes("Sign conversion")
  );
  if (!button) throw new Error("sign button not found");
  return button as HTMLButtonElement;
}

describe("PathPaymentClaimPanel", () => {
  it("renders fixture hops with issuers, bound and price impact, then signs exactly the preview", async () => {
    const client = fakeClient();
    const signTransaction = await render(client);
    await fillAndFindPath();

    const hops = container.querySelector('[aria-label="Conversion hops"]');
    expect(hops?.textContent).toContain("XLM (native)");
    expect(hops?.textContent).toContain(`EURC (issuer ${EURC_ISSUER})`);
    expect(hops?.textContent).toContain(`USDC (issuer ${USDC_ISSUER})`);
    expect(container.textContent).toContain("expected to receive");
    expect(container.textContent).toContain("2.5");
    expect(container.textContent).toContain("Estimated price impact: 3.84%");
    const bound = container.querySelector<HTMLInputElement>(
      'input[aria-label="Conversion bound"]'
    );
    expect(bound?.value).toBe("2.475"); // 1% tolerance below 2.5

    await act(async () => signButton().click());
    await act(async () => {
      await vi.waitFor(() => expect(signTransaction).toHaveBeenCalledTimes(1));
    });
    const signedXdr = signTransaction.mock.calls[0][0] as string;
    const tx = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);
    expect(describePathPaymentTransaction(tx as never)).toEqual({
      mode: "strict-send",
      destination: RECIPIENT,
      sendAsset: "native",
      sendAmount: "100000000",
      destAsset: `USDC:${USDC_ISSUER}`,
      destMin: "24750000",
      path: [`EURC:${EURC_ISSUER}`],
    });
    expect(client.submitSignedTransaction).toHaveBeenCalled();
    expect(container.textContent).toContain("Converted 10 XLM (native)");
  });

  it("a minimum above the expected receipt cannot be signed", async () => {
    const signTransaction = await render(fakeClient());
    await fillAndFindPath();
    await act(async () => setInput("Conversion bound", "3"));
    expect(container.textContent).toContain("below your minimum");
    expect(signButton().disabled).toBe(true);
    await act(async () => signButton().click());
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("no path fails with a clear message and builds nothing", async () => {
    const client = fakeClient({
      fetchQuote: vi.fn(async () => {
        throw new PathPaymentError(
          "no-path",
          `No conversion path found from XLM (native) to USDC (issuer ${USDC_ISSUER}). Nothing was signed and no transaction was built; your withdrawn funds remain in the source asset.`
        );
      }),
    });
    const signTransaction = await render(client);
    await fillAndFindPath();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "No conversion path found"
    );
    expect(container.textContent).not.toContain("Sign conversion");
    expect(signTransaction).not.toHaveBeenCalled();
    expect(client.submitSignedTransaction).not.toHaveBeenCalled();
  });

  it("a path that changes before signing forces a re-preview instead of signing", async () => {
    const rerouted: PathQuote = { ...fixtureQuote, path: [], destAmount: 24_000_000n };
    const client = fakeClient({
      fetchQuoteOrNull: vi.fn(async () => rerouted),
    });
    const signTransaction = await render(client);
    await fillAndFindPath();
    await act(async () => signButton().click());
    expect(signTransaction).not.toHaveBeenCalled();
    expect(client.submitSignedTransaction).not.toHaveBeenCalled();
    expect(container.textContent).toContain("path changed between preview and signing");
    // The new preview is on screen for a fresh decision.
    expect(container.textContent).toContain("2.4");
  });

  it("missing destination trustline blocks signing and offers setup guidance", async () => {
    const client = fakeClient({
      loadAccountState: vi.fn(async () => ({
        sequence: "42",
        balances: parseHorizonBalances({
          balances: [{ asset_type: "native", balance: "50.0000000" }],
        }),
      })),
    });
    const signTransaction = await render(client);
    await fillAndFindPath();
    expect(container.textContent).toContain("No trustline for");
    expect(container.textContent).toContain("changeTrust");
    expect(container.textContent).toContain("Add destination trustline");
    expect(signButton().disabled).toBe(true);
    expect(signTransaction).not.toHaveBeenCalled();
  });
});
