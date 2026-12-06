import { antigravityCliInstallationResponse } from "@/src/server";

/** Installation/version check + Gemini model catalog refresh; never makes a model inference request. */
export async function GET(request: Request) {
	return antigravityCliInstallationResponse(request);
}
