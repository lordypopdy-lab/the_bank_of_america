import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { db } from "@/lib/db";
import type { Profile } from "@/lib/types";

interface AuthState {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  isAdmin: boolean;
  loading: boolean;
  refreshProfile: () => Promise<void>;
  signOut: () => Promise<void>;
  primeLoading: () => void;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const queryClient = useQueryClient();

  // Track the user ID whose roles we have already loaded.
  // If the same user triggers another event (TOKEN_REFRESHED, duplicate
  // SIGNED_IN) we update the session token silently without re-running the
  // DB query or toggling loading — that is what causes the blink.
  const loadedUidRef = useRef<string | null>(null);
  const inflightRef  = useRef(0);

  async function loadContext(uid: string | undefined) {
    const ticket = ++inflightRef.current;

    if (!uid) {
      if (ticket === inflightRef.current) {
        loadedUidRef.current = null;
        setProfile(null);
        setIsAdmin(false);
      }
      return;
    }

    const [{ data: p }, { data: adminResult }] = await Promise.all([
      db.from("profiles").select("*").eq("id", uid).maybeSingle(),
      db.rpc("has_role", { _user_id: uid, _role: "admin" }),
    ]);

    if (ticket !== inflightRef.current) return; // superseded — discard

    loadedUidRef.current = uid;
    setProfile((p as Profile) ?? null);
    setIsAdmin(adminResult === true);
  }

  useEffect(() => {
    let mounted = true;

    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event, s) => {
        if (!mounted) return;

        if (event === "SIGNED_OUT") {
          loadedUidRef.current = null;
          setSession(null);
          setProfile(null);
          setIsAdmin(false);
          setLoading(false);
          queryClient.clear();
          return;
        }

        const uid = s?.user?.id;

        // TOKEN_REFRESHED: the user identity hasn't changed — just swap the
        // session object silently. No loading state change, no DB query.
        if (event === "TOKEN_REFRESHED") {
          setSession(s);
          return;
        }

        // If this event is for the same user we already loaded (e.g. a
        // duplicate SIGNED_IN that Supabase emits right after INITIAL_SESSION),
        // just update the session token without re-running the role check.
        if (uid && uid === loadedUidRef.current) {
          setSession(s);
          return;
        }

        // New user or first load — run the full role check.
        setSession(s);
        setLoading(true);

        void loadContext(uid).then(() => {
          if (mounted) setLoading(false);
        });
      },
    );

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      session,
      user: session?.user ?? null,
      profile,
      isAdmin,
      loading,
      primeLoading: () => setLoading(true),
      refreshProfile: async () => {
        // Force a fresh role check regardless of cache.
        loadedUidRef.current = null;
        setLoading(true);
        await loadContext(session?.user?.id);
        setLoading(false);
      },
      signOut: async () => {
        await queryClient.cancelQueries();
        queryClient.clear();
        await supabase.auth.signOut();
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, profile, isAdmin, loading],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
