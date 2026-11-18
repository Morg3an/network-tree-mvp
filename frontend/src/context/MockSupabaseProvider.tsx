// frontend/src/context/MockSupabaseProvider.tsx
//
// MockSupabaseProvider: Context provider for managing the Mock Data Engine,
// simulated personas (Admin 1, Partner, Member Two), and offline test states.

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { mockStore, SEED_USERS, type MockUser } from "@/lib/mock-data-engine";
import { mockSupabase } from "@/lib/mock-supabase-client";

interface MockSupabaseContextType {
  isMockMode: boolean;
  toggleMockMode: () => void;
  currentUser: MockUser | null;
  simulatedUsers: MockUser[];
  simulateLogin: (email: string) => Promise<void>;
  resetMockState: () => void;
}

const MockSupabaseContext =
  /* @__PURE__ */ createContext<MockSupabaseContextType | null>(null);

export function MockSupabaseProvider({ children }: { children: ReactNode }) {
  const [isMockMode, setIsMockMode] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    const stored = localStorage.getItem("use_mock_data");
    return stored === "true" || import.meta.env.VITE_USE_MOCK_DATA === "true";
  });

  const [currentUser, setCurrentUser] = useState<MockUser | null>(
    mockStore.currentUser,
  );

  useEffect(() => {
    return mockStore.subscribe(() => {
      setCurrentUser(mockStore.currentUser);
    });
  }, []);

  const toggleMockMode = () => {
    const next = !isMockMode;
    setIsMockMode(next);
    if (typeof window !== "undefined") {
      localStorage.setItem("use_mock_data", String(next));
      // Reload to switch client singleton seamlessly
      window.location.reload();
    }
  };

  const simulateLogin = async (email: string) => {
    // If not in mock mode, activate mock mode first
    if (!isMockMode && typeof window !== "undefined") {
      localStorage.setItem("use_mock_data", "true");
      setIsMockMode(true);
    }
    await mockSupabase.auth.signInWithPassword({ email });
  };

  const resetMockState = () => {
    mockStore.reset();
  };

  return (
    <MockSupabaseContext.Provider
      value={{
        isMockMode,
        toggleMockMode,
        currentUser,
        simulatedUsers: SEED_USERS.slice(0, 4), // Admin 1, Admin 2, Partner, Member Two
        simulateLogin,
        resetMockState,
      }}
    >
      {children}
    </MockSupabaseContext.Provider>
  );
}

export function useMockSupabase() {
  const context = useContext(MockSupabaseContext);
  if (!context) {
    throw new Error(
      "useMockSupabase must be used within a MockSupabaseProvider",
    );
  }
  return context;
}
