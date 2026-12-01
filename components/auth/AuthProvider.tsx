"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { authApi, authStorage, ApiClientError, TransientApiError, type AuthSession, type AuthUser } from "@/lib/auth";

type AuthContextValue = {
  initialized: boolean;
  isAuthenticated: boolean;
  user: AuthUser | null;
  accessToken: string | null;
  login: (input: { email: string; password: string }) => Promise<void>;
  register: (input: { firstName: string; lastName: string; email: string; password: string }) => Promise<void>;
  logout: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [initialized, setInitialized] = useState(false);
  const [sessionError, setSessionError] = useState<TransientApiError | null>(null);
  const generation = useRef(0);

  const loadSession = useCallback(() => {
    const current = ++generation.current;
    return authApi.getSession().then((result) => {
      if (current !== generation.current) return;
      if (result.authenticated && result.user?.status === "active") {
        const nextSession = { user: result.user };
        authStorage.save(nextSession);
        setSession(nextSession);
      } else {
        authStorage.clear();
        setSession(null);
      }
      setInitialized(true);
    }).catch((error: unknown) => {
      if (current !== generation.current) return;
      if (error instanceof ApiClientError && (error.status === 401 || error.status === 403)) {
        authStorage.clear();
        setSession(null);
        setInitialized(true);
      } else {
        setSessionError(error instanceof TransientApiError ? error : new TransientApiError("Unable to verify your session right now. Please try again."));
      }
    });
  }, []);

  const retrySession = () => {
    setInitialized(false);
    setSessionError(null);
    void loadSession();
  };

  useEffect(() => {
    void loadSession();
    return () => { generation.current += 1; };
  }, [loadSession]);

  const logout = async () => {
    generation.current += 1;
    authStorage.clear();
    setSession(null);
    setSessionError(null);
    setInitialized(true);
    try {
      await authApi.logout();
    } catch {
      // Local logout must still work while the service is unavailable.
    }
  };

  const acceptSession = (nextSession: AuthSession) => {
    authStorage.save(nextSession);
    setSession(nextSession);
    setSessionError(null);
    setInitialized(true);
  };
  const value: AuthContextValue = {
    initialized,
    isAuthenticated: initialized && !sessionError && Boolean(session?.user),
    user: session?.user ?? null,
    accessToken: null,
    async login(input) {
      const current = ++generation.current;
      const nextSession = await authApi.login(input);
      if (current === generation.current) acceptSession(nextSession);
    },
    async register(input) {
      const current = ++generation.current;
      const nextSession = await authApi.register(input);
      if (current === generation.current) acceptSession(nextSession);
    },
    logout,
  };

  return (
    <AuthContext.Provider value={value}>
      {sessionError ? (
        <div className="grid min-h-screen place-items-center bg-[#f2f5fa] p-6 text-center text-sm text-[#445072]">
          <div role="alert" className="max-w-md space-y-4">
            <p>{sessionError.message}</p>
            {sessionError.status === 429 ? <p>Too many requests. Please wait a moment before retrying.</p> : null}
            <button type="button" onClick={() => void retrySession()} className="rounded bg-[#263f72] px-4 py-2 text-white">Retry session check</button>
            <button type="button" onClick={() => void logout().then(() => window.location.assign("/login"))} className="block w-full underline">Sign out and go to sign in</button>
          </div>
        </div>
      ) : !initialized ? (
        <div role="status" className="grid min-h-screen place-items-center text-sm text-[#445072]">Loading your workspace...</div>
      ) : children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used within AuthProvider");
  return context;
};
