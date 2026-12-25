import { createContext, type ReactNode } from "react";

/** How a view an agent drew shows its attached files. Apart from the view's own code, which loads only once there is one to show. */
export const AgentFilesContext = createContext<((index: number, imageOnly: boolean, alt?: string) => ReactNode) | undefined>(undefined);
