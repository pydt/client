import { Injectable, inject } from "@angular/core";
import { CivGame, PlatformSaveLocation, GameStore, BasePath, Platform } from "pydt-shared";
import { RPC_INVOKE } from "../rpcChannels";
import { isEmpty, merge, omit } from "lodash-es";
import { SafeMetadataLoader } from "./safeMetadataLoader";
import { STORAGE_CONFIG } from "../storageConfig";
import { Subject } from "rxjs";

const FIELDS_NOT_TO_PERSIST = ["basePaths", "isNew"];

export class PydtSettingsData {
  launchCiv = true;
  startOnBoot = false;
  startHidden = false;
  turnApiEnabled = false;
  turnApiPort = 47821;
  numSaves = 100;
  gameStores: { [index: string]: GameStore } = {};
  savePaths: { [index: string]: string } = {};
  // Both Civ 6 helpers are opt-in: intro skip edits AppOptions.txt and (on Windows)
  // locks the logo movie files while the game starts, and auto-start installs a
  // temporary mod and relies on undocumented Civ 6 behavior.
  civ6SkipIntroVideo = false;
  civ6HotSeatAutoStart = false;
  autoDownload = false;
  autoPlay = false;
  // Off: one notification per new turn (forum #9205). On: keep re-notifying about turns still waiting.
  turnReminder = false;
  turnReminderMinutes = 15;

  // Nothing saved yet: a fresh install, or nobody has saved Settings (only saving writes the file)
  readonly isNew: boolean;

  constructor(
    civGames: CivGame[],
    prevData: PydtSettingsData,
    private basePaths: { [index: string]: string },
  ) {
    this.isNew = isEmpty(prevData);

    if (!this.isNew) {
      merge(this, omit(prevData, FIELDS_NOT_TO_PERSIST));

      // Make sure numSaves is an int
      this.numSaves = parseInt(this.numSaves.toString(), 10);
      this.turnReminderMinutes = parseInt(String(this.turnReminderMinutes), 10) || 15;
    }

    for (const civGame of civGames) {
      for (const gameStoreKey of Object.keys(GameStore)) {
        if (!this.gameStores[civGame.id] && civGame.dataPaths[GameStore[gameStoreKey] as GameStore]) {
          const dataPath = this.getDefaultDataPath(civGame, GameStore[gameStoreKey] as GameStore);

          if (window.pydtApi.fs.existsSync(dataPath)) {
            this.gameStores[civGame.id] = GameStore[gameStoreKey] as GameStore;
            break;
          }
        }
      }

      // Ensure gamestore settings are valid
      if (!civGame.dataPaths[this.gameStores[civGame.id]]) {
        // If invalid, find first valid option
        for (const gs of Object.values(GameStore)) {
          const dp = civGame.dataPaths[gs];

          if (dp) {
            this.gameStores[civGame.id] = gs;
            break;
          }
        }
      }
    }
  }

  async save(): Promise<void> {
    await window.pydtApi.ipc.invoke(RPC_INVOKE.STORAGE_SET, STORAGE_CONFIG.SETTINGS, omit(this, FIELDS_NOT_TO_PERSIST));
  }

  getDefaultDataPath(civGame: CivGame, gameStore?: GameStore): string {
    const location: PlatformSaveLocation = civGame.saveLocations[window.pydtApi.platform];
    const finalStore = gameStore || this.getGameStore(civGame);

    let result = window.pydtApi.path.normalize(
      window.pydtApi.path.join(
        this.basePaths[location.basePath],
        location.prefix,
        location.dataPathOverrides?.[finalStore] || civGame.dataPaths[finalStore],
      ),
    );

    if (window.pydtApi.platform === Platform.Linux.toString()) {
      // User could be running proton on linux, see if proton path exists
      const protonLocation: PlatformSaveLocation = civGame.saveLocations[Platform.LinuxProton];

      if (protonLocation) {
        const protonPath = window.pydtApi.path.normalize(
          window.pydtApi.path.join(
            this.basePaths[protonLocation.basePath],
            protonLocation.prefix,
            protonLocation.dataPathOverrides?.[finalStore] || civGame.dataPaths[finalStore],
          ),
        );

        if (window.pydtApi.fs.existsSync(protonPath)) {
          result = protonPath;
        }
      }
    }

    return result;
  }

  getDefaultSavePath(civGame: CivGame): string {
    return window.pydtApi.path.normalize(window.pydtApi.path.join(this.getDefaultDataPath(civGame), civGame.savePath));
  }

  getGameStore(civGame: CivGame): GameStore {
    return this.gameStores[civGame.id];
  }

  setGameStore(civGame: CivGame, gameStore: GameStore): void {
    this.gameStores[civGame.id] = gameStore;
  }

  getSavePath(civGame: CivGame, returnDefault = true): string {
    if (this.savePaths[civGame.id]) {
      return this.savePaths[civGame.id];
    }

    if (returnDefault) {
      return this.getDefaultSavePath(civGame);
    }

    return "";
  }

  setSavePath(civGame: CivGame, savePath: string): void {
    this.savePaths[civGame.id] = savePath;
  }

  shouldSkipCiv6Intro(civGame: CivGame): boolean {
    return civGame.id === CIV6_GAME_ID && this.launchCiv && this.civ6SkipIntroVideo;
  }

  shouldHotSeatAutoStartCiv6(civGame: CivGame): boolean {
    return civGame.id === CIV6_GAME_ID && this.launchCiv && this.civ6HotSeatAutoStart;
  }
}

export const CIV6_GAME_ID = "CIV6";

// TODO: find a guinea pig willing to verify this on macOS and Linux.
export const isCiv6HotSeatAutoStartExtraBeta = (): boolean => window.pydtApi.platform !== Platform.Windows.toString();

@Injectable()
export class PydtSettingsFactory {
  private readonly metadataLoader = inject(SafeMetadataLoader);

  // Emits whenever settings are saved, so already-mounted components (e.g. HomeComponent's
  // autoPlay check) can react immediately instead of waiting for their next poll cycle.
  readonly settingsChanged$ = new Subject<void>();

  async getSettings(): Promise<PydtSettingsData> {
    const settings = await window.pydtApi.ipc.invoke<PydtSettingsData>(RPC_INVOKE.STORAGE_GET, STORAGE_CONFIG.SETTINGS);

    const metadata = await this.metadataLoader.loadMetadata();

    const basePaths = {};

    // Get all basepaths so we don't need async in PydtSettingsData
    for (const basePath of Object.values(BasePath)) {
      basePaths[basePath] = await window.pydtApi.ipc.invoke(RPC_INVOKE.GET_PATH, basePath);
    }

    return new PydtSettingsData(metadata?.civGames || [], settings, basePaths);
  }
}
