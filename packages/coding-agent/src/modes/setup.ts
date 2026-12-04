import { getOAuthCredentialProvider } from "@marsai-org/ai/oauth";
import { CustomEndpointWizardComponent } from "@marsai-org/tui/overlays/custom-endpoint-wizard";
import { runProviderSetupWizard as runProviderWizard } from "@marsai-org/tui/setup/lazy";
import type { SetupHost, SetupScene } from "@marsai-org/tui/setup/scenes/types";
import {
	ALL_SCENES,
	CURRENT_SETUP_VERSION,
	runSetupWizard as runWizard,
	type RunSetupWizardOptions,
	selectSetupScenes as selectScenes,
	type SetupSceneSelectionOptions,
	setupWizardAllowed,
} from "@marsai-org/tui/setup/wizard";
import type { Settings } from "../config/settings";
import { canSelfUpdate } from "../cli/update-cli";
import { captureBrowserSession } from "../utils/browser-session";
import { applyCustomEndpointResult, detectContextWindowsForWizard } from "./custom-endpoint-apply";
import { createModelBrowserSource } from "./model-browser-source";
import type { InteractiveModeContext } from "./types";

import {
	cfgColorBlindMode,
	cfgComposerShape,
	cfgSetupVersion,
	cfgSymbolPreset,
	cfgThemeDark,
	cfgThemeLight,
	cfgUpdateAuto,
} from "./settings";
import { cfgDisabledProviders, cfgModelRoleStorage } from "../config/model-settings";

export { ALL_SCENES, CURRENT_SETUP_VERSION, setupWizardAllowed };
export type { SetupScene, SetupSceneHost } from "@marsai-org/tui/setup/scenes/types";
export { runStartupSplash } from "@marsai-org/tui/setup/startup-splash";

/** Bind application preferences and runtime effects to the setup presentation. */
export function createSetupHost(ctx: InteractiveModeContext): SetupHost {
	const modelSource = createModelBrowserSource(ctx.settings, model => ctx.session.effectiveServiceTier(model));
	return {
		ui: ctx.ui,
		get statusLine() {
			return ctx.statusLine;
		},
		get composerShape() {
			return cfgComposerShape.get(ctx.settings);
		},
		get symbolPreset() {
			return cfgSymbolPreset.get(ctx.settings);
		},
		get colorBlindMode() {
			return cfgColorBlindMode.get(ctx.settings);
		},
		get disabledProviders() {
			return cfgDisabledProviders.get(ctx.settings);
		},
		get autoUpdate() {
			return cfgUpdateAuto.get(ctx.settings);
		},
		get authStorage() {
			return ctx.session.modelRegistry.authStorage;
		},
		modelSource,
		getModels: () => ({
			available: ctx.session.modelRegistry.getAvailable("all"),
			all: ctx.session.modelRegistry.getAll("all"),
			current: ctx.session.model,
		}),
		refreshModels: () => ctx.session.modelRegistry.refresh("online-if-uncached"),
		selectModel: async (model, selector) => {
			const projectScope = cfgModelRoleStorage.get(ctx.settings) === "project";
			await ctx.session.setModel(model, "default", { selector, persist: !projectScope });
			if (projectScope) ctx.settings.setProjectModelRole("default", selector);
			await ctx.settings.flush();
		},
		refreshProvider: async provider => {
			// An OAuth alias (`openai-codex-device`) stores its credential under the base provider.
			await ctx.session.modelRegistry.refreshProvider(getOAuthCredentialProvider(provider), "online");
			await ctx.session.refreshScopedModels();
		},
		saveComposerShape: async shape => {
			cfgComposerShape.set(ctx.settings, shape);
			await ctx.settings.flush();
		},
		saveSymbolPreset: preset => {
			cfgSymbolPreset.set(ctx.settings, preset);
		},
		saveColorBlindMode: enabled => {
			cfgColorBlindMode.set(ctx.settings, enabled);
		},
		saveTheme: (mode, name) => {
			(mode === "dark" ? cfgThemeDark : cfgThemeLight).set(ctx.settings, name);
		},
		openCustomEndpoint: () => {
			// The setup wizard owns the screen, so the flow opens as an overlay on
			// top of it rather than replacing the (absent) editor slot.
			let handle: { hide(): void } | undefined;
			const close = () => {
				handle?.hide();
				handle = undefined;
				ctx.ui.requestRender();
			};
			const wizard = new CustomEndpointWizardComponent(
				async result => {
					close();
					try {
						const message = await applyCustomEndpointResult(result, {
							settings: ctx.settings,
							authStorage: ctx.session.modelRegistry.authStorage,
							modelRegistry: ctx.session.modelRegistry,
						});
						ctx.showStatus(`✓ ${message}`);
					} catch (error) {
						ctx.showError(
							`Failed to configure custom endpoint: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				},
				close,
				() => ctx.ui.requestRender(),
				undefined,
				{ detectContextWindows: detectContextWindowsForWizard },
			);
			handle = ctx.ui.showOverlay(wizard);
		},
		canAutoUpdate: () => canSelfUpdate(),
		saveAutoUpdate: async enabled => {
			cfgUpdateAuto.set(ctx.settings, enabled);
			await ctx.settings.flush();
		},
		captureBrowserSession,
		openInBrowser: url => ctx.openInBrowser(url),
		markComplete: version => markSetupWizardComplete(ctx.settings, version),
		playWelcomeIntro: () => ctx.playWelcomeIntro(),
		showError: message => ctx.showError(message),
	};
}

/** Persist completion only after the setup overlay finishes. */
export async function markSetupWizardComplete(settings: Settings, version = CURRENT_SETUP_VERSION): Promise<void> {
	cfgSetupVersion.set(settings, version);
	await settings.flush();
}

/** Select eligible setup scenes using the application's live capabilities. */
export function selectSetupScenes(
	storedVersion: number,
	scenes: readonly SetupScene[],
	ctx?: InteractiveModeContext,
	options: SetupSceneSelectionOptions = {},
): Promise<SetupScene[]> {
	return selectScenes(storedVersion, scenes, ctx ? createSetupHost(ctx) : undefined, options);
}

/** Run setup with application-owned persistence and provider effects. */
export function runSetupWizard(
	ctx: InteractiveModeContext,
	scenes: readonly SetupScene[] = ALL_SCENES,
	options: RunSetupWizardOptions = {},
): Promise<void> {
	return runWizard(createSetupHost(ctx), scenes, options);
}

/** Open provider setup without advancing onboarding or replaying the welcome intro. */
export function runProviderSetupWizard(ctx: InteractiveModeContext): Promise<void> {
	return runProviderWizard(createSetupHost(ctx));
}
