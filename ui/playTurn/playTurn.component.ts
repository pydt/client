import { HttpErrorResponse } from "@angular/common/http";
import {
  Component,
  HostListener,
  Input,
  NgZone,
  OnDestroy,
  OnInit,
  inject,
  ChangeDetectionStrategy,
} from "@angular/core";
import { Router } from "@angular/router";
import {
  GameService,
  GameTurnResponse,
  SteamProfileMap,
  CivGame,
  CountdownUtility,
  GameSpeedPipe,
  MapPipe,
  MapSizePipe,
} from "pydt-shared";
import { PydtSettingsFactory, PydtSettingsData } from "../shared/pydtSettings";
import { PlayTurnState } from "./playTurnState.service";
import { TurnCacheService, TurnDownloader } from "../shared/turnCacheService";
import { SafeMetadataLoader } from "../shared/safeMetadataLoader";
import { RPC_INVOKE, RPC_TO_MAIN } from "../rpcChannels";
import { Observable, Subject } from "rxjs";
import { takeUntil } from "rxjs/operators";
import { ProgressbarComponent } from "ngx-bootstrap/progressbar";
import { GamePlayersComponent } from "../home/gamePlayers.component";
import { MarkdownComponent } from "ngx-markdown";
import { AsyncPipe } from "@angular/common";

// The save upload to S3 failed (after the fallback, when the api sent one). status 0 = network error.
class UploadError extends Error {
  constructor(public readonly status: number) {
    super(
      `Uploading the save failed (${status ? `status ${status}` : "network error"}). Please try again in a few minutes.`,
    );
  }
}

// The API's own message if it sent one; a timeout or dropped connection has none
const apiErrorMessage = (err: unknown, fallback: string): string =>
  (err instanceof HttpErrorResponse && (err.error as { errorMessage?: string } | null)?.errorMessage) || fallback;

@Component({
  selector: "pydt-play-turn",
  templateUrl: "./playTurn.component.html",
  styleUrls: ["./playTurn.component.css"],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    ProgressbarComponent,
    GamePlayersComponent,
    MarkdownComponent,
    AsyncPipe,
    GameSpeedPipe,
    MapPipe,
    MapSizePipe,
  ],
})
export class PlayTurnComponent implements OnInit, OnDestroy {
  readonly playTurnState = inject(PlayTurnState);
  private readonly metadataLoader = inject(SafeMetadataLoader);
  private readonly turnCacheService = inject(TurnCacheService);
  private readonly gameService = inject(GameService);
  private readonly pydtSettingsFactory = inject(PydtSettingsFactory);
  private readonly router = inject(Router);
  private readonly ngZone = inject(NgZone);

  @Input() gamePlayerProfiles: SteamProfileMap;
  status = "Downloading Save File...";
  saveFileToUpload: string;
  abort: boolean;
  downloaded: boolean;
  curBytes: number;
  maxBytes: number;
  settings: PydtSettingsData;
  games: CivGame[];
  xhr: XMLHttpRequest;
  turnDownloader: TurnDownloader;
  private saveDir: string;
  private archiveDir: string;
  private saveFileToPlay: string;
  // The turn file as we wrote it, so the save watcher can ignore metadata-only changes to it
  private downloadedFile: { path: string; mtimeMs: number; size: number };
  private civ6AutostartAttempted = false;
  lastTurnText$: Observable<string>;
  private readonly destroy$ = new Subject<void>();

  @HostListener("click", ["$event"])
  onMouseEnter(event: MouseEvent): boolean {
    const href = (event.srcElement as { href?: string }).href;

    if (href) {
      window.pydtApi.ipc.send(RPC_TO_MAIN.OPEN_URL, href);
    }

    event.preventDefault();
    return false;
  }

  get civGame(): CivGame {
    return this.games.find(x => x.id === this.playTurnState.game.gameType);
  }

  ngOnInit(): void {
    void this.init();
  }

  private async init(): Promise<void> {
    // The game only lives in memory, so it's gone if the window reloads on this screen (Rollbar #2644)
    if (!this.playTurnState.game) {
      this.goHome();
      return;
    }

    this.abort = false;
    this.settings = await this.pydtSettingsFactory.getSettings();

    const metadata = await this.metadataLoader.loadMetadata();

    if (!metadata) {
      return;
    }

    this.games = metadata.civGames;
    this.lastTurnText$ = CountdownUtility.lastTurnOrTimerExpires$(this.playTurnState.game);

    try {
      this.saveDir = this.settings.getSavePath(this.civGame);

      if (!window.pydtApi.fs.existsSync(this.saveDir)) {
        window.pydtApi.fs.mkdirp(this.saveDir);
      }

      this.archiveDir = window.pydtApi.path.join(this.saveDir, "pydt-archive");

      if (!window.pydtApi.fs.existsSync(this.archiveDir)) {
        window.pydtApi.fs.mkdirp(this.archiveDir);
      }

      this.saveFileToPlay = window.pydtApi.path.join(
        this.saveDir,
        `(PYDT) Play This One!.${this.civGame.saveExtension}`,
      );
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(err);
      this.abort = true;
      this.status =
        "Unable to locate/create save file directory.  " +
        'Are you using OneDrive and have the "Files On-Demand" option enabled?  ' +
        "The PYDT client will not work in this mode. :(";
      throw err;
    }

    this.turnDownloader = this.turnCacheService.get(this.playTurnState.game);

    this.turnDownloader.startDownload();

    const curData = this.turnDownloader.data$.value;

    if (curData) {
      this.status = "Turn already downloaded, validating...";

      let turn: GameTurnResponse;

      try {
        turn = await this.gameService.getTurn(this.playTurnState.game.gameId, "yup").toPromise();
      } catch (err) {
        // Usually the turn moved on since the game list loaded (skipped, reverted), or we're offline
        // eslint-disable-next-line no-console
        console.error("Error validating turn", err);
        this.turnDownloader = null;
        this.abort = true;
        this.status = apiErrorMessage(err, "Couldn't validate this turn, please try again in a few minutes.");
        return;
      }

      if (turn.version === curData.version) {
        this.status = "Turn downloaded & validated, moving to save location...";
      } else {
        this.status = "Turn data is out of date, re-downloading...";
        this.turnDownloader.abort();
        this.turnDownloader.startDownload();
      }
    }

    this.turnDownloader.error$.pipe(takeUntil(this.destroy$)).subscribe(err => {
      if (err) {
        this.turnDownloader = null;
        this.status = err;
        this.abort = true;
      }
    });

    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    this.turnDownloader?.data$.pipe(takeUntil(this.destroy$)).subscribe(async data => {
      if (data) {
        setTimeout(() => {
          this.turnDownloader = null;
        }, 500);

        try {
          window.pydtApi.fs.writeFileSync(this.saveFileToPlay, data.data);

          const written = window.pydtApi.fs.statSync(this.saveFileToPlay);

          this.downloadedFile = { path: this.saveFileToPlay, mtimeMs: written.mtimeMs, size: written.size };

          await new Promise(sleepResolve => setTimeout(sleepResolve, 500));

          const url = this.civGame.runUrls[this.settings.getGameStore(this.civGame)];

          await this.ngZone.run(async () => {
            if (this.settings.launchCiv) {
              await this.prepareCiv6IntroSkip();
              await this.prepareCiv6Autostart();
              window.pydtApi.ipc.send(RPC_TO_MAIN.OPEN_URL, url);
            }

            await this.watchForSave();

            if (this.settings.autoPlay && this.saveFileToUpload) {
              await this.submitFile();
            }
          });
        } catch (err) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          this.status = err;
          this.abort = true;
        }
      }
    });
  }

  ngOnDestroy(): void {
    this.destroy$.next();

    void this.revertCiv6Autostart();

    if (this.xhr) {
      this.xhr.abort();
      this.xhr = null;
    }

    if (this.turnDownloader) {
      this.turnDownloader.abort();
      this.turnDownloader = null;
    }
  }

  private async prepareCiv6IntroSkip(): Promise<void> {
    if (!this.settings.shouldSkipCiv6Intro(this.civGame)) {
      return;
    }

    const result = await window.pydtApi.ipc.invoke<{ ok: boolean; message: string }>(
      RPC_INVOKE.CIV6_INTRO_SKIP_PREPARE,
      { dataPath: this.settings.getDefaultDataPath(this.civGame) },
    );

    if (!result?.ok) {
      window.pydtApi.ipc.send(RPC_TO_MAIN.LOG_ERROR, `Intro skip unavailable: ${result?.message}`);
    }
  }

  // Install the AutoHotseat mod and set PlayNowSave in AppOptions.txt
  private async prepareCiv6Autostart(): Promise<void> {
    if (!this.settings.shouldHotSeatAutoStartCiv6(this.civGame)) {
      return;
    }

    this.civ6AutostartAttempted = true;

    const result = await window.pydtApi.ipc.invoke<{ ok: boolean; message: string }>(
      RPC_INVOKE.CIV6_AUTOSTART_PREPARE,
      {
        dataPath: this.settings.getDefaultDataPath(this.civGame),
        savePath: this.saveFileToPlay,
      },
    );

    if (!result?.ok) {
      window.pydtApi.ipc.send(RPC_TO_MAIN.LOG_ERROR, `Falling back to normal launch: ${result?.message}`);
    }
  }

  private async revertCiv6Autostart(): Promise<void> {
    if (!this.civ6AutostartAttempted) {
      return;
    }

    this.civ6AutostartAttempted = false;

    await window.pydtApi.ipc.invoke(RPC_INVOKE.CIV6_AUTOSTART_REVERT, {
      dataPath: this.settings.getDefaultDataPath(this.civGame),
      waitForExit: true,
    });
  }

  // Starts watching right away, so an early save isn't missed (forum #14520). Cloud folders like OneDrive
  // touching the downloaded file's attributes (PR #150) are filtered out by ignoreUnchanged, not by waiting.
  public async watchForSave(): Promise<void> {
    this.curBytes = this.maxBytes = null;
    this.status = "Downloaded file!<br />Play Your Damn Turn!";
    this.saveFileToUpload = null;
    this.abort = false;
    this.downloaded = true;

    const path = await window.pydtApi.startChokidar({
      path: this.saveDir,
      awaitWriteFinish: this.civGame.awaitWriteFinish,
      ignoreUnchanged: this.downloadedFile,
    });

    this.ngZone.run(() => {
      this.status = `Detected new save: ${window.pydtApi.path
        .basename(path)
        .replace(`.${this.civGame.saveExtension}`, "")}.  Submit turn?`;
      this.downloaded = false;
      this.saveFileToUpload = path;
    });
  }

  async submitFile(): Promise<void> {
    const fileBeingUploaded = this.saveFileToUpload;

    this.status = "Uploading...";
    this.abort = false;
    this.saveFileToUpload = null;

    let fileData: Uint8Array;

    try {
      fileData = await window.pydtApi.readFileGzipped(fileBeingUploaded);
    } catch (err) {
      if (window.pydtApi.fs.existsSync(fileBeingUploaded)) {
        throw err;
      }

      // The detected save was moved or deleted before it was submitted (Rollbar #2633, #2637, #2638).
      // Watch for the next save instead of sitting on "Uploading..." forever. If the game was replacing
      // the file (delete, then write) when Submit was clicked, the new one is about to land.
      void this.watchForSave();
      this.status = `Couldn't find the save file ${window.pydtApi.path.basename(
        fileBeingUploaded,
      )} anymore.<br />Save your turn in game again and PYDT will pick it up.`;
      return;
    }

    const moveTo = window.pydtApi.path.join(
      this.archiveDir,
      `${this.playTurnState.game.gameId.slice(0, 8)}_${window.pydtApi.path.basename(fileBeingUploaded)}`,
    );

    try {
      const startResp = await this.gameService.startSubmit(this.playTurnState.game.gameId).toPromise();

      // Resolves with the HTTP status, or 0 for a network error
      const putSave = (url: string) =>
        new Promise<number>(resolve => {
          this.xhr = new XMLHttpRequest();
          this.xhr.open("PUT", url, true);

          this.xhr.upload.onprogress = e => {
            this.ngZone.run(() => {
              if (e.lengthComputable) {
                this.curBytes = Math.round(e.loaded / 1024);
                this.maxBytes = Math.round(e.total / 1024);
              }
            });
          };

          this.xhr.onload = () => {
            resolve(this.xhr.status);
            this.xhr = null;
          };

          this.xhr.onerror = () => {
            resolve(0);
            this.xhr = null;
          };

          this.xhr.setRequestHeader("Content-Type", "application/octet-stream");
          this.xhr.send(fileData as unknown as ArrayBuffer);
        });

      let uploadStatus = await putSave(startResp.putUrl);

      // S3 Transfer Acceleration has had 504 outages (forum #14499); retry once on the regular endpoint
      if ((uploadStatus === 0 || uploadStatus >= 500) && startResp.fallbackPutUrl) {
        console.warn(`Save upload through S3 Transfer Acceleration failed (${uploadStatus}), retrying directly`);
        this.curBytes = 0;
        uploadStatus = await putSave(startResp.fallbackPutUrl);
      }

      if (uploadStatus !== 200) {
        throw new UploadError(uploadStatus);
      }

      await this.gameService.finishSubmit(this.playTurnState.game.gameId).toPromise();
      window.pydtApi.fs.renameSync(fileBeingUploaded, moveTo);

      // If original save file still exists, delete it
      if (window.pydtApi.fs.existsSync(this.saveFileToPlay)) {
        window.pydtApi.fs.unlinkSync(this.saveFileToPlay);
      }
    } catch (err) {
      this.status = "There was an error submitting your turn.  Please try again.";

      if (err instanceof HttpErrorResponse) {
        this.status = apiErrorMessage(err, this.status);
      } else if (err instanceof UploadError) {
        this.status = err.message;
      }

      this.curBytes = this.maxBytes = null;
      this.saveFileToUpload = fileBeingUploaded;
      this.abort = true;
      return;
    }

    // If we've got too many archived files, delete some...
    const files: string[] = window.pydtApi.fs
      .readdirSync(this.archiveDir)
      .flatMap(x => {
        const file = window.pydtApi.path.join(this.archiveDir, x);
        const stat = window.pydtApi.fs.statSync(file);

        if (stat.isDirectory) {
          // Ignore directories
          return [];
        }

        return [
          {
            file,
            time: window.pydtApi.fs.statSync(file).ctime.getTime(),
          },
        ];
      })
      .sort((a, b) => a.time - b.time)
      .map(x => x.file);

    while (files.length > this.settings.numSaves) {
      window.pydtApi.fs.unlinkSync(files.shift());
    }

    this.goHome();
  }

  goHome(): void {
    this.ngZone.run(() => {
      void this.router.navigate(["/"]);
    });
  }

  get gameUrl() {
    return `https://www.playyourdamnturn.com/game/${this.playTurnState.game.gameId}`;
  }
}
