import { redirect } from "next/navigation";

import { getSessionFromCookies, TransientAuthError } from "@/lib/server/auth-session";

export default async function AuthLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const session = await getSessionFromCookies().catch((error: unknown) => {
    if (error instanceof TransientAuthError) return null;
    throw error;
  });
  if (session?.user) {
    redirect("/dashboard");
  }

  return children;
}
