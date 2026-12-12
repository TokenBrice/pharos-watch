// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";

import { ContractDeployments } from "@/components/stablecoin-detail/contract-deployments";
import { CHAIN_META } from "@shared/types/chain-identity";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";

vi.mock("next/image", () => ({
  default: ({ alt = "", ...props }: { alt?: string; [key: string]: unknown }) => (
    <img alt={alt} {...props} />
  ),
}));

const contracts = [
  ["ethereum", "0x1111111111111111111111111111111111111111"],
  ["arbitrum", "0x2222222222222222222222222222222222222222"],
  ["base", "0x3333333333333333333333333333333333333333"],
  ["optimism", "0x4444444444444444444444444444444444444444"],
  ["polygon", "0x5555555555555555555555555555555555555555"],
  ["avalanche", "0x6666666666666666666666666666666666666666"],
  ["bsc", "0x7777777777777777777777777777777777777777"],
] as const;

const meta = {
  id: "test-usd",
  contracts: contracts.map(([chain, address]) => ({ chain, address, decimals: 18 })),
};

function mockClipboard() {
  const writeText = vi.fn();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.gtag = undefined;
});

describe("ContractDeployments interactions", () => {
  it("selects a contract chain, opens the explorer, and copies the selected address", async () => {
    vi.useFakeTimers();
    const writeText = mockClipboard();
    window.gtag = vi.fn();

    const { container } = render(<ContractDeployments coinId={meta.id} contracts={meta.contracts} />);
    const mobileGrid = container.querySelector("[data-contract-chips]");
    expect(mobileGrid).not.toBeNull();

    expect(screen.getByText("7 deployments tracked across Ethereum, Arbitrum, Base, and Optimism, plus 3 more.")).toBeTruthy();

    // Phone chips are labeled with the chain name, never an icon alone.
    const baseChip = within(mobileGrid as HTMLElement).getByRole("button", { name: /Base contract 0x3333/i });
    expect(baseChip.textContent).toBe("Base");
    fireEvent.click(baseChip);
    expect(baseChip.getAttribute("aria-pressed")).toBe("true");

    const selectedContract = screen.getByText("Selected contract").closest("div");
    expect(selectedContract).not.toBeNull();
    expect(within(selectedContract as HTMLElement).getByText("Base")).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "View on Base explorer" })[0]?.getAttribute("href")).toBe(
      "https://basescan.org/address/0x3333333333333333333333333333333333333333",
    );

    // Two matches: the mobile quick row and the desktop labeled row.
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Copy Base contract address" })[0]);
    });

    expect(writeText).toHaveBeenCalledWith("0x3333333333333333333333333333333333333333");
    expect(window.gtag).toHaveBeenCalledWith("event", "contract_copied", {
      coin_id: "test-usd",
      chain: "base",
    });
    expect(container.querySelector(".pharos-copy-ring")).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Base contract address copied.");
  });

  it("selects the exact deployment when one chain has multiple contracts", async () => {
    vi.useFakeTimers();
    const writeText = mockClipboard();

    const deployments = ["a", "b"].map((digit) => ({ chain: "base", address: `0x${digit.repeat(40)}`, decimals: 18 }));
    const { container } = render(<ContractDeployments coinId={meta.id} contracts={deployments} />);
    const mobileGrid = container.querySelector("[data-contract-chips]");
    expect(mobileGrid).not.toBeNull();

    // Two chips on one chain are told apart by their addresses.
    const secondChip = within(mobileGrid as HTMLElement).getByRole("button", { name: /Base contract 0xbbbb/i });
    expect(secondChip.textContent).toBe("Base0xbbbb...bbbb");
    fireEvent.click(secondChip);

    const selectedContract = screen.getByText("Selected contract").closest("div");
    expect(selectedContract).not.toBeNull();
    expect(within(selectedContract as HTMLElement).getByText("0xbbbb...bbbb")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getAllByRole("button", { name: "Copy Base contract address" })[0]);
    });

    expect(writeText).toHaveBeenCalledWith("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  });

  it.each(["unavailable", "failing"] as const)(
    "does not report copy success when writeText rejects and legacy copy is %s",
    async (legacyCopy) => {
      const writeText = mockClipboard().mockRejectedValue(new Error("Permission denied"));
      const execCommand = vi.fn().mockReturnValue(false);
      const previousExecCommand = document.execCommand;
      Object.defineProperty(document, "execCommand", {
        configurable: true, value: legacyCopy === "failing" ? execCommand : undefined,
      });
      window.gtag = vi.fn();
      try {
        const { container } = render(<ContractDeployments coinId={meta.id} contracts={meta.contracts} />);
        if (legacyCopy === "failing") {
          fireEvent.click(screen.getByRole("button", { name: "Search all 7 contract deployments" }));
        }
        const surface = within(screen.queryByRole("dialog") ?? container);
        await act(async () => {
          fireEvent.click(surface.getAllByRole("button", { name: "Copy Ethereum contract address" })[0]);
        });
        expect(writeText).toHaveBeenCalledWith(contracts[0][1]);
        if (legacyCopy === "failing") expect(execCommand).toHaveBeenCalledWith("copy");
        expect(document.querySelector(".pharos-copy-ring")).toBeNull();
        expect(document.querySelector(".lucide-check.opacity-100")).toBeNull();
        expect(surface.getByRole("status").textContent).toContain("Copy failed");
        const fallback = surface.getByRole<HTMLInputElement>("textbox", { name: "Ethereum contract address" });
        expect(document.activeElement).toBe(fallback);
        expect(fallback.readOnly).toBe(true);
        expect(fallback.value.slice(fallback.selectionStart!, fallback.selectionEnd!)).toBe(contracts[0][1]);
        expect(window.gtag).not.toHaveBeenCalledWith("event", "contract_copied", expect.anything());
      } finally {
        Object.defineProperty(document, "execCommand", { configurable: true, value: previousExecCommand });
      }
    },
  );

  it("renders desktop labeled contract tiles with copy and explorer actions, and no address stub", () => {
    render(<ContractDeployments coinId={meta.id} contracts={meta.contracts} />);

    // Each deployment gets a labeled tile: chain link + copy button + explorer
    // link. A tile is too narrow for a readable address, so it prints none
    // (the full address is the tile's title and lives in the fold).
    const arbitrumLink = screen.getAllByRole("link", { name: "Arbitrum" })[0];
    expect(arbitrumLink).toBeTruthy();
    expect(screen.queryByText("0x2222...2222")).toBeNull();
    expect(arbitrumLink.closest("[title]")?.getAttribute("title")).toBe("0x2222222222222222222222222222222222222222");
    expect(screen.getByRole("button", { name: "Copy Arbitrum contract address" })).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "View Arbitrum contract on explorer" }).getAttribute("href"),
    ).toBe("https://arbiscan.io/address/0x2222222222222222222222222222222222222222");
    // Search opens separately, without expanding the preview inline.
    expect(screen.queryAllByRole("button", { name: "Show all 7 chains" })).toHaveLength(0);
    expect(screen.getByText("Contract addresses")).toBeTruthy();
  });

  it("keeps the fold and searches, inspects and copies beyond the twelve-item preview", async () => {
    const writeText = mockClipboard();
    const { address } = meta.contracts[1];
    const thirteen = [...manyContracts, meta.contracts[1]];
    render(<ContractDeployments coinId={meta.id} contracts={thirteen} />);

    expect(screen.getAllByRole("button", { name: /^Copy .* contract address$/ })).toHaveLength(13); // 12 tiles + quick row
    expect(screen.getByText(`Arbitrum ${address}`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy Arbitrum contract address" })).toBeNull();
    expect(screen.getByText("Contract addresses")).toBeTruthy();
    expect(screen.getByText("(13)")).toBeTruthy();
    const trigger = screen.getByRole("button", { name: "Search all 13 contract deployments" });
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole("dialog"));
    const search = dialog.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "no match" } });
    expect(dialog.getByText(/No deployments matching/)).toBeTruthy();
    fireEvent.change(search, { target: { value: address } });
    expect(dialog.getByText(address)).toBeTruthy();
    expect(dialog.getByRole("link", { name: "View Arbitrum contract on explorer" }).getAttribute("href"))
      .toBe(`https://arbiscan.io/address/${address}`);
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: /^Copy / })); });
    expect(writeText).toHaveBeenCalledWith(address);
    expect(dialog.getByRole("status").textContent).toBe("Arbitrum contract address copied.");
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    fireEvent.click(trigger);
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("");
  });

});

const manyContracts: NonNullable<StablecoinMeta["contracts"]> = [
  ...Array.from({ length: 10 }, (_, index) => ({
    chain: index < 6 ? "ethereum" : "base",
    address: `0x${(index + 1).toString(16).padStart(40, "0")}`,
    decimals: index === 4 ? 6 : 18,
  })),
  { chain: "solana", address: "So11111111111111111111111111111111111111112", decimals: 9 },
  { chain: "injective", address: "factory/inj1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/inj1bb", decimals: null, kind: "native-denom" },
];

function foldRows(container: ParentNode) {
  return [...container.querySelectorAll<HTMLElement>("details[data-module-fold] li")];
}

describe("ContractDeployments complete address list", () => {
  it("renders every recorded deployment as closed plain text, including the last row", () => {
    const markup = renderToStaticMarkup(
      <ContractDeployments coinId={meta.id} contracts={manyContracts} />,
    );

    expect(markup).toContain("Contract addresses");
    expect(markup).toContain("(12)");
    // Closed by default: the fold carries no `open` attribute until asked.
    expect(markup).not.toMatch(/<details[^>]*\sopen(?:[=\s>])/);

    for (const contract of manyContracts) {
      const chainName = CHAIN_META[contract.chain]?.name ?? contract.chain;
      expect(markup).toContain(`>${chainName} ${contract.address}<`);
    }

    const list = markup.slice(markup.indexOf("<ul"), markup.indexOf("</ul>") + "</ul>".length);
    expect(list).toContain("Injective factory/inj1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/inj1bb");
    // Compact static rows only: two interactive mounts for USDC's 88
    // deployments measured ~1.26 MB, so one row stays a text line.
    expect(list.length / manyContracts.length).toBeLessThan(150);
    expect(list).not.toContain("<button");
    expect(list).not.toContain("<svg");
    // Plain rows: no per-deployment ids or rail twins to resolve.
    expect(list).not.toContain(" id=");
    expect(list).not.toContain("data-anchor-twin");
  });

  it("renders the plain list once, only in the in-flow card", () => {
    const { container } = render(
      <>
        <ContractDeployments coinId={meta.id} contracts={manyContracts} compact />
        <ContractDeployments coinId={meta.id} contracts={manyContracts} />
      </>,
    );

    const folds = container.querySelectorAll("details[data-module-fold]");
    expect(folds).toHaveLength(1);
    expect(foldRows(container)).toHaveLength(manyContracts.length);
    expect(container.querySelectorAll("[id^='contract-']")).toHaveLength(0);
    expect(container.querySelectorAll("li[data-anchor-twin]")).toHaveLength(0);
    // The card's own `#contracts` owner stays single across responsive mounts.
    expect(container.querySelectorAll("#contracts")).toHaveLength(1);
  });

  it("caps the rail list at four rows and opens a searchable deployment modal without adding a fold", () => {
    const { container } = render(<ContractDeployments coinId={meta.id} contracts={manyContracts} compact />);

    expect(container.querySelectorAll("details[data-module-fold]")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Copy Injective contract address" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search all 12 contract deployments" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Contract deployments (12)");
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter contract deployments" }), {
      target: { value: "Injective" },
    });
    expect(screen.getByRole("button", { name: "Copy Injective contract address" })).toBeTruthy();
  });

  it("renders no card for an empty contract list", () => {
    expect(renderToStaticMarkup(<ContractDeployments coinId={meta.id} contracts={[]} />)).toBe("");
  });

  it("still offers the full address fold for a single deployment", () => {
    const single = [{ chain: "ethereum", address: "0xcccccccccccccccccccccccccccccccccccccccc", decimals: 18 }] as NonNullable<
      StablecoinMeta["contracts"]
    >;
    const markup = renderToStaticMarkup(<ContractDeployments coinId={meta.id} contracts={single} />);

    expect(markup).toContain("Contract addresses");
    expect(markup).toContain("(1)");
    expect(markup).toContain(">Ethereum 0xcccccccccccccccccccccccccccccccccccccccc<");
  });
});
