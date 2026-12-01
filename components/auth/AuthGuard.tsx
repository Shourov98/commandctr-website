"use client";

import { useEffect, type ReactNode } from "react";

import { useAuth } from "./AuthProvider";

export default function AuthGuard({ children, recoverSession = false }: { children?: ReactNode; recoverSession?: boolean }) {
  const { initialized, isAuthenticated } = useAuth();

  useEffect(() => {
    if (initialized && !isAuthenticated) {
      window.location.replace("/login");
    } else if (initialized && isAuthenticated && recoverSession) {
      // The server withheld this page while validation was unavailable. Request it again only after verification.
      window.location.reload();
    }
  }, [initialized, isAuthenticated, recoverSession]);

  if (!initialized || (recoverSession && isAuthenticated)) {
    return <div className="grid min-h-screen place-items-center text-sm text-[#445072]">Loading your workspace...</div>;
  }

  if (!isAuthenticated) {
    return <div className="grid min-h-screen place-items-center text-sm text-[#445072]">Redirecting to sign in...</div>;
  }

  return <>{children}</>;
}
