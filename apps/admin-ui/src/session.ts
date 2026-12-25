import { ref, type Ref } from 'vue'
import type { UserSummary } from '@hundred-artisans/shared'
import { api, ApiError } from './api'

/**
 * The signed-in user, shared across the app. The session cookie itself is
 * HTTP-only and never read by the UI.
 */
export const currentUser: Ref<UserSummary | null> = ref(null)

/** Records a user after a successful login or /me call. */
export function setCurrentUser(user: UserSummary): void {
  currentUser.value = user
}

/** Clears client-side session state (the server cookie is cleared by logout). */
export function clearSession(): void {
  currentUser.value = null
}

/**
 * Resolves the current session, calling /api/auth/me when the user is not yet
 * known. Returns null for an anonymous session; other failures propagate.
 */
export async function ensureSession(): Promise<UserSummary | null> {
  if (currentUser.value !== null) return currentUser.value
  try {
    const { user } = await api.me()
    currentUser.value = user
    return user
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null
    throw error
  }
}

/**
 * Resolves the session for a public page (the not-found page): unlike
 * {@link ensureSession} it never throws and never triggers the global 401
 * redirect, so an anonymous visitor who mistyped a URL keeps the explanation
 * page instead of being sent to the login form.
 */
export async function probeCurrentSession(): Promise<UserSummary | null> {
  if (currentUser.value !== null) return currentUser.value
  try {
    const { user } = await api.me({ quiet: true })
    currentUser.value = user
    return user
  } catch {
    // Anonymous and transient network failures alike leave the page without
    // session-only shortcuts; the explanation itself always renders.
    return null
  }
}
