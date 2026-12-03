import { createContext, useContext, useEffect, useState } from 'react'
import { Platform } from 'react-native'
import { Session, User } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'

type Profile = {
  id: string
  username: string
  avatarId: string
  friendCode: string
  colourHex: string
  isGuest: boolean
  cardBackId: string
  cardFaceId: string
}

type AuthContextType = {
  session: Session | null
  user: User | null
  profile: Profile | null
  isGuest: boolean
  isLoading: boolean
  signUp: (email: string, password: string, username: string) => Promise<void>
  signIn: (email: string, password: string) => Promise<void>
  signOut: () => Promise<void>
  continueAsGuest: (username: string) => void
  updateProfile: (updates: Partial<Profile>) => Promise<void>
}

const AuthContext = createContext<AuthContextType | null>(null)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [user, setUser] = useState<User | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [isGuest, setIsGuest] = useState(false)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    let mounted = true

    // Single 30-second safety timeout — Supabase free tier cold starts can take this long.
    // On timeout: stop loading and show auth screen. Do NOT fall back to guest mode —
    // the user may have a real account and should be given the chance to sign in.
    const safetyTimeout = setTimeout(() => {
      if (mounted && isLoading) {
        console.warn('Auth timeout after 30s — showing auth screen')
        setIsLoading(false)
      }
    }, 30000)

    // Check session with one retry on failure — handles transient network errors
    // on Supabase free tier cold starts.
    const checkSession = async (attempt = 1): Promise<void> => {
      try {
        const { data: { session } } = await supabase.auth.getSession()

        if (!mounted) return
        clearTimeout(safetyTimeout)

        if (session?.user) {
          // Real session — clear any stale guest data and proceed as authenticated user
          setIsGuest(false)
          if (Platform.OS === 'web') {
            localStorage.removeItem('guest_profile')
          }
          setSession(session)
          setUser(session.user)
          fetchProfile(session.user.id)
        } else {
          // Supabase explicitly confirmed no session — only now restore guest if stored
          if (Platform.OS === 'web') {
            const stored = localStorage.getItem('guest_profile')
            if (stored) {
              try {
                const guestProfile = JSON.parse(stored)
                setIsGuest(true)
                setProfile(guestProfile)
              } catch {}
            }
          }
          setIsLoading(false)
        }
      } catch (err) {
        if (!mounted) return
        if (attempt < 2) {
          console.log('Session check failed, retrying in 3s...')
          await new Promise(resolve => setTimeout(resolve, 3000))
          return checkSession(attempt + 1)
        }
        // Both attempts failed — do NOT fall back to guest. Show auth screen.
        console.error('Session check failed after retries:', err)
        clearTimeout(safetyTimeout)
        setIsLoading(false)
      }
    }

    checkSession()

    // Listen for auth changes
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        if (event === 'SIGNED_IN' && session?.user) {
          // Clear guest state FIRST so AuthGate sees the correct state atomically
          setIsGuest(false)
          if (Platform.OS === 'web') {
            localStorage.removeItem('guest_profile')
          }
          setSession(session)
          setUser(session.user)
          await fetchProfile(session.user.id)
        } else if (event === 'SIGNED_OUT') {
          setIsGuest(false)
          setSession(null)
          setUser(null)
          setProfile(null)
          setIsLoading(false)
        } else if (event === 'TOKEN_REFRESHED' && session?.user) {
          setSession(session)
          setUser(session.user)
        } else if (!session) {
          setSession(null)
          setUser(null)
          setProfile(null)
          setIsLoading(false)
        }
      }
    )

    return () => {
      mounted = false
      clearTimeout(safetyTimeout)
      subscription.unsubscribe()
    }
  }, [])

  const fetchProfile = async (userId: string, attempt = 1): Promise<void> => {
    try {
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 10000)

      // abortSignal must be applied before single() — single() narrows the
      // builder to a PostgrestBuilder, which no longer exposes it.
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .abortSignal(controller.signal)
        .single()

      clearTimeout(timeoutId)

      if (error) {
        // If profile doesn't exist yet — trigger was slow, retry
        if (error.code === 'PGRST116' && attempt < 3) {
          console.log(`Profile not found, retrying... (attempt ${attempt})`)
          await new Promise(resolve => setTimeout(resolve, 2000))
          return fetchProfile(userId, attempt + 1)
        }
        console.warn('Profile fetch error:', error)
        setIsLoading(false)
        return
      }

      if (data) {
        setProfile({
          id: data.id,
          username: data.username,
          avatarId: data.avatar_id,
          friendCode: data.friend_code,
          colourHex: data.colour_hex,
          isGuest: data.is_guest,
          cardBackId: data.card_back_id ?? 'back_00',
          cardFaceId: data.card_face_id ?? 'face_00',
        })
      }
    } catch (err: unknown) {
      const e = err as { name?: string }
      if (e?.name === 'AbortError' && attempt < 3) {
        console.log(`Profile fetch timed out, retrying... (attempt ${attempt})`)
        await new Promise(resolve => setTimeout(resolve, 2000))
        return fetchProfile(userId, attempt + 1)
      }
      console.warn('Profile fetch failed after retries:', err)
    } finally {
      setIsLoading(false)
    }
  }

  const signUp = async (email: string, password: string, username: string) => {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { username } }
    })
    if (error) throw error
    // Eagerly clear guest state so the UI updates before onAuthStateChange fires
    if (data?.session) {
      setIsGuest(false)
      if (Platform.OS === 'web') {
        localStorage.removeItem('guest_profile')
      }
    }
  }

  const signIn = async (email: string, password: string) => {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) throw error
    // Eagerly clear guest state so the UI updates before onAuthStateChange fires
    if (data?.session) {
      setIsGuest(false)
      if (Platform.OS === 'web') {
        localStorage.removeItem('guest_profile')
      }
    }
  }

  const signOut = async () => {
    if (Platform.OS === 'web') {
      localStorage.removeItem('guest_profile')
    }
    setIsGuest(false)
    setProfile(null)
    await supabase.auth.signOut()
  }

  const continueAsGuest = (username: string) => {
    const guestProfile = {
      id: `guest_${Date.now()}`,
      username,
      avatarId: 'avatar_01',
      friendCode: '',
      colourHex: '#378ADD',
      isGuest: true,
      cardBackId: 'back_00',
      cardFaceId: 'face_00',
    }

    if (Platform.OS === 'web') {
      localStorage.setItem('guest_profile', JSON.stringify(guestProfile))
    }

    setIsGuest(true)
    setProfile(guestProfile)
    setIsLoading(false)
  }

  const updateProfile = async (updates: Partial<Profile>) => {
    if (!user) return
    const { error } = await supabase
      .from('profiles')
      .update({
        username: updates.username,
        avatar_id: updates.avatarId,
        colour_hex: updates.colourHex,
        card_back_id: updates.cardBackId,
        card_face_id: updates.cardFaceId,
        updated_at: new Date().toISOString(),
      })
      .eq('id', user.id)
    if (error) throw error
    setProfile(prev => prev ? { ...prev, ...updates } : null)
  }

  return (
    <AuthContext.Provider value={{
      session, user, profile, isGuest, isLoading,
      signUp, signIn, signOut, continueAsGuest, updateProfile
    }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
