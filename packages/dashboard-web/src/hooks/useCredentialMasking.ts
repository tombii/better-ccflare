import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchConfigFlag, saveConfigFlag } from "../lib/config-flag-api";

export const CREDENTIAL_MASKING_QUERY_KEY = ["credential-masking"] as const;
const PATH = "/api/config/credential-masking";

export function useCredentialMasking() {
	const query = useQuery({
		queryKey: CREDENTIAL_MASKING_QUERY_KEY,
		queryFn: () => fetchConfigFlag(PATH),
		staleTime: 15_000,
		refetchInterval: 30_000,
	});
	return { ...query, enabled: query.data?.enabled };
}

/** Named so the POST wiring is testable without a DOM. */
export function saveCredentialMasking(enabled: boolean) {
	return saveConfigFlag(PATH, enabled);
}

export function useSetCredentialMasking() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: saveCredentialMasking,
		onSuccess: (flag) => {
			client.setQueryData(CREDENTIAL_MASKING_QUERY_KEY, flag);
		},
	});
}
