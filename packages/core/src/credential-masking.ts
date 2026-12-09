/** Runtime mirror of the persisted setting, initialized at boot and on writes. */
let enabled = false;

export function setCredentialMaskingEnabled(value: boolean): void {
	enabled = value;
}

export function isCredentialMaskingEnabled(): boolean {
	return enabled;
}
