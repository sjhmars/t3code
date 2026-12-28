export const DSH_NODE_VERSION = "24.24.0";
export const DSH_CLI_VERSION = "0.3.0-rc.4";
export const DSH_CLI_PACKAGE = "@deepseek-ai/dsh";
export const DSH_CLI_INTEGRITY =
  "sha512-oFCpk2UMNSwwVECCq7HIbOD7zwg7z9CXkaDKXhUd00AdsE7fG6WFd4P32AN+qmO+uwvloK5QqHMReu1823p37Q==";
export const DSH_OFFICIAL_API_HOSTS = ["api.deepseek.com"] as const;
export const DSH_DEFAULT_KEY_REF = "DEEPSEEK_API_KEY";
export const DSH_ACCOUNT_ROUTE = "deepseek-account";
export const DSH_OFFICIAL_ROUTE = "deepseek-official";
export const DSH_LOGIN_TIMEOUT_MS = 10 * 60_000;

export interface DshNodeAsset {
  readonly version: string;
  readonly fileName: string;
  readonly url: string;
  readonly sha256: string;
  readonly archiveBytes: number;
}

const DSH_NODE_ASSETS: Readonly<Record<string, DshNodeAsset>> = {
  "win32-x64": {
    version: DSH_NODE_VERSION,
    fileName: "node-v24.24.0-win-x64.zip",
    url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip",
    sha256: "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
    archiveBytes: 37_858_374,
  },
  "win32-arm64": {
    version: DSH_NODE_VERSION,
    fileName: "node-v24.24.0-win-arm64.zip",
    url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-arm64.zip",
    sha256: "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f",
    archiveBytes: 33_985_219,
  },
};

export const resolveDshNodeAsset = (platform: string, arch: string) =>
  DSH_NODE_ASSETS[`${platform}-${arch}`] ?? null;
