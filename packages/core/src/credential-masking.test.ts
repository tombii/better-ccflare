import { afterEach, describe, expect, it } from "bun:test";
import {
	isCredentialMaskingEnabled,
	setCredentialMaskingEnabled,
} from "./credential-masking";

afterEach(() => setCredentialMaskingEnabled(false));

describe("credential masking flag", () => {
	it("defaults off", () => {
		expect(isCredentialMaskingEnabled()).toBe(false);
	});
	it("follows writes", () => {
		setCredentialMaskingEnabled(true);
		expect(isCredentialMaskingEnabled()).toBe(true);
		setCredentialMaskingEnabled(false);
		expect(isCredentialMaskingEnabled()).toBe(false);
	});
});
