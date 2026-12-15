import { createContext } from "react"

export interface ResponseFileActions {
  save: () => boolean
  open: () => boolean
  savedPath?: string
  copyBase64?: () => boolean
  copyMetadata?: () => boolean
  // Saves the large value under the Source cursor or on the selected Visual row.
  saveValue?: () => boolean
}

export const ResponseFileContext = createContext<ResponseFileActions | null>(
  null,
)
