import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { TUI } from "@marsai-org/tui";
import { setKeyHintPlatform } from "@marsai-org/tui/app-keybindings";
import { LoginDialogComponent } from "@marsai-org/tui/overlays/login-dialog";
import { applyHyperlinkSetting } from "@marsai-org/tui/render/hyperlink";
import { initTheme, setSymbolPreset } from "@marsai-org/tui/theme";

/** Minimal TUI stub — the dialog only calls requestRender/setFocus. */
function makeDialog(): LoginDialogComponent {
	const tui = { requestRender() {}, setFocus() {} } as unknown as TUI;
	return new LoginDialogComponent(
		tui,
		"openai-codex",
		() => {},
		() => {},
	);
}

describe("LoginDialogComponent manual code input", () => {
	beforeAll(async () => {
		await initTheme();
	});

	it("captures a pasted fallback redirect URL and resolves on submit", async () => {
		// Regression for #5339: paste-code providers (Codex) route the fallback
		// URL through the focused dialog. Without a mounted input, the paste is
		// dropped and login never completes.
		const dialog = makeDialog();
		dialog.showProgress("Waiting for callback");

		const pending = dialog.showManualInput("Paste the authorization code:");
		expect(dialog.render(80).join("\n")).toContain("Paste the authorization code");

		const url = "http://localhost:1455/auth/callback?code=THECODE&state=abc";
		dialog.pasteText(url);
		dialog.handleInput("\r");

		expect(await pending).toBe(url);
	});

	it("rejects the pending input when another callback path wins", async () => {
		const dialog = makeDialog();
		const settled = new AbortController();
		const error = new Error("native callback received");
		const pending = dialog.showManualInput("Paste the authorization code:", settled.signal);

		settled.abort(error);

		await expect(pending).rejects.toBe(error);
	});

	it("reuses the mounted input across re-prompts instead of stacking duplicates", async () => {
		// The OAuth callback loop re-invokes onManualCodeInput after an invalid
		// paste; the second prompt must not append a duplicate input/hint block.
		const dialog = makeDialog();
		dialog.showProgress("Waiting for callback");

		const first = dialog.showManualInput("Paste the code:");
		dialog.handleInput("garbage");
		dialog.handleInput("\r");
		expect(await first).toBe("garbage");

		const second = dialog.showManualInput("Paste the code:");
		const rendered = dialog.render(80).join("\n");
		expect(rendered.split("Paste the code:").length - 1).toBe(1);
		// A stale value from the first attempt must not leak into the retry; the field says why it is back.
		expect(rendered).not.toContain("garbage");
		expect(rendered).toContain("Couldn't read a code from that");

		const url = "http://localhost:1455/auth/callback?code=OK&state=abc";
		dialog.pasteText(url);
		dialog.handleInput("\r");
		expect(await second).toBe(url);
	});

	describe("auth link formatting and title wording", () => {
		afterEach(async () => {
			applyHyperlinkSetting("auto");
			setKeyHintPlatform(undefined);
			await setSymbolPreset("unicode");
		});

		it("uses 'Log in to' title and formats click hint via urlHyperlink without awkward glyph+click", async () => {
			applyHyperlinkSetting("always");
			await setSymbolPreset("unicode");
			setKeyHintPlatform("darwin");

			const dialog = makeDialog();
			dialog.showAuth("https://example.com/auth");
			const raw = dialog.render(80).join("\n");
			const plain = Bun.stripANSI(raw);

			expect(plain).toContain("Log in to ");
			expect(plain).not.toContain("Login to ");
			expect(plain).toContain("⌘ click to open");
			expect(plain).not.toContain("⌘+click");
			// Click hint uses ST-terminated OSC 8 from urlHyperlink, not raw BEL.
			expect(raw).toContain("https://example.com/auth\x1b\\⌘ click to open\x1b]8;;\x1b\\");

			setKeyHintPlatform("linux");
			dialog.showAuth("https://example.com/auth");
			const linuxPlain = Bun.stripANSI(dialog.render(80).join("\n"));
			expect(linuxPlain).toContain("Ctrl+click to open");
		});

		it("omits click-to-open hint when hyperlinks are disabled", () => {
			applyHyperlinkSetting("off");
			const dialog = makeDialog();
			dialog.showAuth("https://example.com/auth");
			const plain = Bun.stripANSI(dialog.render(80).join("\n"));
			expect(plain).not.toContain("click to open");
		});
	});
});
