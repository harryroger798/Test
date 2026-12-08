import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { BrowserWindow } from 'electron';
import { BinaryManager } from './binary-manager';

/**
 * GitHub release info for a binary.
 */
interface ReleaseInfo {
  tag_name: string;
  assets: Array<{
    name: string;
    browser_download_url: string;
    size: number;
  }>;
}

/**
 * Binary update configuration.
 */
interface BinaryConfig {
  name: string;
  repo: string; // GitHub owner/repo
  getCurrentVersion: () => Promise<string>;
  getAssetName: () => string;
  getBinaryPath: () => string;
  checkInterval: number; // ms between checks
}

/**
 * Manages automatic updates for bundled binaries (yt-dlp, FFmpeg, Deno, POT provider).
 * Checks GitHub releases for new versions and downloads updates in the background.
 */
export class BinaryUpdater {
  private binaryManager: BinaryManager;
  private mainWindow: BrowserWindow | null = null;
  private intervals: ReturnType<typeof setInterval>[] = [];
  private updating: Set<string> = new Set();

  constructor(binaryManager: BinaryManager) {
    this.binaryManager = binaryManager;
  }

  /**
   * Initialize binary updater with window reference and start periodic checks.
   */
  init(mainWindow: BrowserWindow): void {
    this.mainWindow = mainWindow;

    const configs = this.getBinaryConfigs();

    // Check each binary on startup (staggered to avoid hammering GitHub API)
    configs.forEach((config, index) => {
      setTimeout(() => {
        this.checkAndUpdate(config);
      }, 30000 + index * 15000); // Start after 30s, stagger by 15s

      // Periodic checks
      const interval = setInterval(() => {
        this.checkAndUpdate(config);
      }, config.checkInterval);
      this.intervals.push(interval);
    });
  }

  /**
   * Get configurations for all updatable binaries.
   */
  private getBinaryConfigs(): BinaryConfig[] {
    const platform = this.getPlatformSuffix();

    return [
      {
        name: 'yt-dlp',
        repo: 'yt-dlp/yt-dlp-nightly-builds',
        getCurrentVersion: async () => this.getLocalVersion('yt-dlp'),
        getAssetName: () => {
          if (process.platform === 'win32') return 'yt-dlp.exe';
          if (process.platform === 'darwin') return 'yt-dlp_macos';
          return 'yt-dlp_linux';
        },
        getBinaryPath: () => this.binaryManager.getWritableYtdlpPath(),
        checkInterval: 6 * 60 * 60 * 1000, // Every 6 hours (nightly builds update frequently)
      },
      {
        name: 'ffmpeg',
        repo: 'yt-dlp/FFmpeg-Builds',
        getCurrentVersion: async () => this.getLocalVersion('ffmpeg'),
        getAssetName: () => {
          if (process.platform === 'win32') return `ffmpeg-master-latest-${platform}-gpl.zip`;
          if (process.platform === 'darwin') return `ffmpeg-master-latest-${platform}-gpl.tar.xz`;
          return `ffmpeg-master-latest-${platform}-gpl.tar.xz`;
        },
        getBinaryPath: () => this.binaryManager.getFfmpegPath(),
        checkInterval: 7 * 24 * 60 * 60 * 1000, // Weekly
      },
      {
        name: 'bgutil-pot',
        repo: 'jim60105/bgutil-ytdlp-pot-provider-rs',
        getCurrentVersion: async () => this.getLocalVersion('bgutil-pot'),
        getAssetName: () => {
          if (process.platform === 'win32') return 'bgutil-pot-windows-x86_64.exe';
          if (process.platform === 'darwin') return 'bgutil-pot-macos-x86_64';
          return 'bgutil-pot-linux-x86_64';
        },
        getBinaryPath: () => this.binaryManager.getPotProviderPath(),
        checkInterval: 7 * 24 * 60 * 60 * 1000, // Weekly
      },
    ];
  }

  /**
   * Check for updates and download if available.
   */
  private async checkAndUpdate(config: BinaryConfig): Promise<void> {
    if (this.updating.has(config.name)) return;

    try {
      this.updating.add(config.name);
      this.sendStatus(config.name, 'checking');
      console.log(`[GrabTube] Checking for ${config.name} updates...`);

      const release = await this.getLatestRelease(config.repo);
      if (!release) {
        this.sendStatus(config.name, 'error', 'Failed to check for updates');
        return;
      }

      const latestVersion = release.tag_name.replace(/^v/, '');
      let currentVersion: string;
      try {
        currentVersion = await config.getCurrentVersion();
      } catch {
        currentVersion = 'unknown';
      }

      if (currentVersion !== 'unknown' && this.compareVersions(currentVersion, latestVersion) >= 0) {
        this.sendStatus(config.name, 'up-to-date', undefined, currentVersion);
        console.log(`[GrabTube] ${config.name} is up to date (${currentVersion})`);
        return;
      }

      // Find the correct asset
      const assetName = config.getAssetName();
      const asset = release.assets.find((a) => a.name === assetName);
      if (!asset) {
        console.warn(`[GrabTube] No asset found for ${config.name}: ${assetName}`);
        this.sendStatus(config.name, 'error', `Asset not found: ${assetName}`);
        return;
      }

      console.log(`[GrabTube] Updating ${config.name}: ${currentVersion} -> ${latestVersion}`);
      this.sendStatus(config.name, 'downloading', undefined, latestVersion);

      // Download to temp file
      const tmpPath = path.join(os.tmpdir(), `grabtube-update-${config.name}-${Date.now()}`);
      await this.downloadFile(asset.browser_download_url, tmpPath, (percent) => {
        this.sendStatus(config.name, 'downloading', undefined, latestVersion, percent);
      });

      // Replace the binary atomically: write to temp in same dir, then rename
      const binaryPath = config.getBinaryPath();
      if (binaryPath && binaryPath !== 'yt-dlp' && binaryPath !== 'ffmpeg') {
        // Backup old binary
        const backupPath = binaryPath + '.backup';
        // Ensure the destination directory exists (user-writable bin dir)
        fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
        // Atomic staging path — same directory so rename() is atomic on same filesystem
        const stagingPath = binaryPath + '.new';
        if (fs.existsSync(binaryPath)) {
          fs.copyFileSync(binaryPath, backupPath);
        }

        try {
          // Stage: copy downloaded file next to target
          fs.copyFileSync(tmpPath, stagingPath);
          fs.chmodSync(stagingPath, 0o755);

          // Atomic replace: rename is atomic on same filesystem
          fs.renameSync(stagingPath, binaryPath);

          // Save version info
          this.saveVersionInfo(config.name, latestVersion);

          console.log(`[GrabTube] ${config.name} updated to ${latestVersion}`);
          this.sendStatus(config.name, 'updated', undefined, latestVersion);

          // Clean up backup
          if (fs.existsSync(backupPath)) {
            fs.unlinkSync(backupPath);
          }
        } catch (err) {
          // Clean up staging file if it exists
          if (fs.existsSync(stagingPath)) {
            try { fs.unlinkSync(stagingPath); } catch { /* ignore */ }
          }
          // Restore from backup
          if (fs.existsSync(backupPath)) {
            fs.copyFileSync(backupPath, binaryPath);
            fs.unlinkSync(backupPath);
          }
          throw err;
        }
      }

      // Clean up temp file
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.warn(`[GrabTube] Failed to update ${config.name}:`, message);
      this.sendStatus(config.name, 'error', message);
    } finally {
      this.updating.delete(config.name);
    }
  }

  /**
   * Fetch latest release info from GitHub API.
   */
  /**
   * Maximum number of HTTP redirects to follow (prevents infinite redirect loops).
   */
  private static readonly MAX_REDIRECTS = 5;

  private getLatestRelease(repo: string): Promise<ReleaseInfo | null> {
    return new Promise((resolve) => {
      const fetchWithRedirects = (url: string, redirectCount: number) => {
        if (redirectCount > BinaryUpdater.MAX_REDIRECTS) {
          console.warn('[GrabTube] Too many redirects fetching release info');
          resolve(null);
          return;
        }
        https.get(url, { headers: { 'User-Agent': 'GrabTube/1.0.0' } }, (res) => {
          if (res.statusCode === 302 || res.statusCode === 301) {
            const redirectUrl = res.headers.location;
            if (redirectUrl) {
              // Validate redirect stays on GitHub
              try {
                const parsed = new URL(redirectUrl);
                if (!parsed.hostname.endsWith('github.com') && !parsed.hostname.endsWith('githubusercontent.com')) {
                  console.warn('[GrabTube] Blocked redirect to non-GitHub host:', parsed.hostname);
                  resolve(null);
                  return;
                }
              } catch {
                resolve(null);
                return;
              }
              fetchWithRedirects(redirectUrl, redirectCount + 1);
            } else {
              resolve(null);
            }
            return;
          }

          // Handle rate limiting
          if (res.statusCode === 403 || res.statusCode === 429) {
            console.warn('[GrabTube] GitHub API rate limited');
            resolve(null);
            return;
          }

          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            try { resolve(JSON.parse(data)); } catch { resolve(null); }
          });
        }).on('error', () => resolve(null));
      };

      fetchWithRedirects(`https://api.github.com/repos/${repo}/releases/latest`, 0);
    });
  }

  /**
   * Download a file with progress callback.
   */
  private downloadFile(
    url: string,
    destPath: string,
    onProgress?: (percent: number) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let redirectCount = 0;
      const makeRequest = (requestUrl: string) => {
        if (redirectCount > BinaryUpdater.MAX_REDIRECTS) {
          reject(new Error('Too many redirects'));
          return;
        }
        // Validate URL before following
        try {
          const parsed = new URL(requestUrl);
          if (!['https:', 'http:'].includes(parsed.protocol)) {
            reject(new Error(`Blocked non-HTTP redirect: ${parsed.protocol}`));
            return;
          }
          if (!parsed.hostname.endsWith('github.com') && !parsed.hostname.endsWith('githubusercontent.com') && !parsed.hostname.endsWith('github-releases.githubusercontent.com')) {
            reject(new Error(`Blocked redirect to untrusted host: ${parsed.hostname}`));
            return;
          }
        } catch {
          reject(new Error('Invalid redirect URL'));
          return;
        }
        const protocol = requestUrl.startsWith('https') ? https : http;
        protocol.get(requestUrl, { headers: { 'User-Agent': 'GrabTube/1.0.0' } }, (res) => {
          if (res.statusCode === 302 || res.statusCode === 301) {
            redirectCount++;
            const redirect = res.headers.location;
            if (redirect) {
              makeRequest(redirect);
            } else {
              reject(new Error('Redirect without location'));
            }
            return;
          }

          if (res.statusCode !== 200) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }

          const totalSize = parseInt(res.headers['content-length'] || '0', 10);
          let downloaded = 0;
          const file = fs.createWriteStream(destPath);

          res.on('data', (chunk: Buffer) => {
            downloaded += chunk.length;
            if (totalSize > 0 && onProgress) {
              onProgress(Math.round((downloaded / totalSize) * 100));
            }
          });

          res.on('error', (err) => {
            file.destroy();
            try { fs.unlinkSync(destPath); } catch { /* ignore */ }
            reject(err);
          });
          res.pipe(file);
          file.on('finish', () => {
            file.close();
            resolve();
          });
          file.on('error', (err) => {
            try { fs.unlinkSync(destPath); } catch { /* ignore */ }
            reject(err);
          });
        }).on('error', reject);
      };

      makeRequest(url);
    });
  }

  /**
   * Get locally stored version for a binary.
   */
  private getLocalVersion(name: string): Promise<string> {
    return new Promise((resolve) => {
      const versionFile = this.getVersionFilePath();
      try {
        if (fs.existsSync(versionFile)) {
          const data = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
          resolve(data[name] || 'unknown');
        } else {
          resolve('unknown');
        }
      } catch {
        resolve('unknown');
      }
    });
  }

  /**
   * Save version info for a binary.
   */
  private saveVersionInfo(name: string, version: string): void {
    const versionFile = this.getVersionFilePath();
    let data: Record<string, string> = {};
    try {
      if (fs.existsSync(versionFile)) {
        data = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
      }
    } catch {
      data = {};
    }
    data[name] = version;
    const dir = path.dirname(versionFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(versionFile, JSON.stringify(data, null, 2));
  }

  private getVersionFilePath(): string {
    const configDir = process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Roaming', 'GrabTube')
      : path.join(os.homedir(), '.config', 'GrabTube');
    return path.join(configDir, 'binary-versions.json');
  }

  /**
   * Compare two semver-ish version strings.
   * Returns: -1 if a < b, 0 if a == b, 1 if a > b
   */
  private compareVersions(a: string, b: string): number {
    // Handle date-based versions like "2026.03.03" and nightly suffixes
    const aParts = a.split(/[.\-]/).map(s => { const n = parseInt(s, 10); return isNaN(n) ? 0 : n; });
    const bParts = b.split(/[.\-]/).map(s => { const n = parseInt(s, 10); return isNaN(n) ? 0 : n; });
    const len = Math.max(aParts.length, bParts.length);
    for (let i = 0; i < len; i++) {
      const aVal = aParts[i] || 0;
      const bVal = bParts[i] || 0;
      if (aVal < bVal) return -1;
      if (aVal > bVal) return 1;
    }
    return 0;
  }

  private getPlatformSuffix(): string {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    if (process.platform === 'win32') return `win64`;
    if (process.platform === 'darwin') return `macos-${arch}`;
    return `linux-${arch}`;
  }

  private sendStatus(
    binary: string,
    status: string,
    error?: string,
    version?: string,
    percent?: number
  ): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('binary-update-status', {
        binary,
        status,
        error,
        version,
        percent,
      });
    }
  }

  /**
   * Force check all binaries for updates.
   */
  async checkAll(): Promise<void> {
    const configs = this.getBinaryConfigs();
    for (const config of configs) {
      await this.checkAndUpdate(config);
    }
  }

  /**
   * Clean up intervals on app quit.
   */
  destroy(): void {
    for (const interval of this.intervals) {
      clearInterval(interval);
    }
    this.intervals = [];
  }
}
