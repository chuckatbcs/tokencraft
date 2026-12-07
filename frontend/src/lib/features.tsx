import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { gatewayEnabled, gatewayRequest, isGatewayEndpointUnavailable } from "./gateway";

type Features = { byok: boolean; workflows: boolean; storage_craft_import?: boolean };
const disabled = { byok: false, workflows: false };
const FeatureContext = createContext<Features | undefined>(undefined);

export function FeatureProvider({ children }: { children: ReactNode }) {
  const [features, setFeatures] = useState<Features>();
  useEffect(() => {
    if (!gatewayEnabled) return;
    const controller = new AbortController();
    gatewayRequest<Features>("/v1/features", { signal: controller.signal })
      .then(({ byok, workflows, storage_craft_import }) => {
        if (!controller.signal.aborted) setFeatures({ byok: byok === true, workflows: workflows === true,
          storage_craft_import: storage_craft_import === true });
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setFeatures(isGatewayEndpointUnavailable(error) ? { byok: true, workflows: true } : disabled);
        }
      });
    return () => controller.abort();
  }, []);
  return <FeatureContext.Provider value={gatewayEnabled ? features : disabled}>{children}</FeatureContext.Provider>;
}

export function useFeatures() {
  return useContext(FeatureContext);
}
