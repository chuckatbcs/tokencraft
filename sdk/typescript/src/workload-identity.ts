export interface WorkloadIdentityToken {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  expires_at: string;
  account_id: string;
  project_id: string;
  principal_id: string;
  credential_id: string;
}
