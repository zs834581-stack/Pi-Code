import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { I18nProvider } from "@/hooks/useI18n";

export default function Home() {
  return (
    <Suspense fallback={<div className="app-loading" role="status" aria-busy="true" />}>
      <I18nProvider>
        <AppShell />
      </I18nProvider>
    </Suspense>
  );
}
