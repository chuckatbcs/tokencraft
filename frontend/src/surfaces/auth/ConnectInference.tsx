import { useSearchParams } from "react-router-dom";
import { API_BASE_URL } from "@/lib/api";
import { safeRedirectPath } from "@/lib/redirect";

export default function ConnectInference() {
  const [params] = useSearchParams();
  const next = safeRedirectPath(params.get("continue"));
  const consent = next?.startsWith("/inference/oauth/authorize?") && !next.includes("#") ? next : null;
  return (
    <section className="space-y-4">
      <h1 className="font-display text-2xl font-bold">Connect an inference app</h1>
      {consent ? <>
        <p>Review the app, project, and permissions before issuing a limited inference key.</p>
        <a className="inline-block font-semibold text-brand underline" href={`${API_BASE_URL}${consent}`}>Review access</a>
      </> : <p role="alert">This inference authorization link is invalid.</p>}
    </section>
  );
}
