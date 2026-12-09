import {
	useCredentialMasking,
	useSetCredentialMasking,
} from "../../hooks/useCredentialMasking";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "../ui/card";
import { Switch } from "../ui/switch";

export function CredentialMaskingCard() {
	const { enabled, isLoading, error } = useCredentialMasking();
	const update = useSetCredentialMasking();
	return (
		<Card>
			<CardHeader>
				<CardTitle>Credential masking</CardTitle>
				<CardDescription>
					Redacts API keys and tokens from requests before they are sent to
					providers and before payloads are stored. The model sees [REDACTED]
					where a credential appeared, so tasks that need the real secret will
					fail while this is on.
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-3">
				<div className="flex items-center justify-between gap-3">
					<label htmlFor="credential-masking">Credential masking</label>
					<Switch
						id="credential-masking"
						checked={enabled === true}
						disabled={isLoading || update.isPending || !!error}
						onCheckedChange={(value) => update.mutate(value)}
					/>
				</div>
				{(error || update.error) && (
					<p role="alert" className="text-sm text-destructive">
						Could not {update.error ? "save" : "load"} credential masking
						settings.
					</p>
				)}
			</CardContent>
		</Card>
	);
}
