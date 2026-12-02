import { createContext } from 'react';

/** Relative links inside a file are rooted at that file, rather than the conversation directory. */
export const FilePreviewBaseContext = createContext<string | null>(null);
