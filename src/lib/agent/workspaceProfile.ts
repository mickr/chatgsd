export type WorkspaceProfile = {
  token: string;
  isolated: boolean;
  identity: string | null;
  projects: boolean;
  skills: boolean;
  mcp: boolean;
  computer: boolean;
  research: boolean;
};
