import { createProvider, type Api, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_CLI_PROVIDER } from "./constants.ts";
import { getAgyModels } from "./catalog.ts";

export function createAntigravityCliProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	const base = createProvider({
		id: ANTIGRAVITY_CLI_PROVIDER,
		name: "Antigravity CLI",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: [],
		api: { stream: streamSimple, streamSimple },
	});
	return {
		...base,
		getModels: () => [...getAgyModels()],
		getAllModels: () => [...getAgyModels()],
	};
}
