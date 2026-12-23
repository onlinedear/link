import { create } from 'zustand'

/**
 * Selected human peer or PeerSync group room.
 * This is not `selectedBotId`, which routes to a bot or a collaboration room.
 */
export const usePeerSelection = create<{
  selectedPeerId: string | null
  selectedRoomId: string | null
  creatingRoom: boolean
  pairingOpen: boolean
  /** Invite token handed in by a `link://peer-invite` link; the dialog fills it in and clears it. */
  prefillInviteToken: string | null
  selectPeer: (peerId: string | null) => void
  selectRoom: (roomId: string | null) => void
  setCreatingRoom: (open: boolean) => void
  setPairingOpen: (open: boolean) => void
  openPairingWithInvite: (token: string) => void
  takePrefillInviteToken: () => string | null
  clear: () => void
}>((set, get) => ({
  selectedPeerId: null,
  selectedRoomId: null,
  creatingRoom: false,
  pairingOpen: false,
  prefillInviteToken: null,
  selectPeer: (peerId) => set({
    selectedPeerId: peerId,
    selectedRoomId: null,
    creatingRoom: false,
    pairingOpen: false
  }),
  selectRoom: (roomId) => set({
    selectedRoomId: roomId,
    selectedPeerId: null,
    creatingRoom: false,
    pairingOpen: false
  }),
  setCreatingRoom: (open) => set({
    creatingRoom: open,
    selectedPeerId: null,
    selectedRoomId: null,
    pairingOpen: false
  }),
  setPairingOpen: (open) => set({ pairingOpen: open }),
  openPairingWithInvite: (token) => set({ pairingOpen: true, prefillInviteToken: token }),
  takePrefillInviteToken: () => {
    const token = get().prefillInviteToken
    if (token !== null) set({ prefillInviteToken: null })
    return token
  },
  clear: () => set({
    selectedPeerId: null,
    selectedRoomId: null,
    creatingRoom: false,
    pairingOpen: false,
    prefillInviteToken: null
  })
}))
