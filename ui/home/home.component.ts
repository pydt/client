import { HttpClient } from "@angular/common/http";
import { Component, OnDestroy, OnInit, inject, ChangeDetectionStrategy } from "@angular/core";
import { ActivatedRoute, NavigationEnd, Router } from "@angular/router";
import { difference, orderBy } from "lodash-es";
import { BusyService, Game, ProfileCacheService, SteamProfileMap, User, UserService } from "pydt-shared";
import { Observable, Subscription, timer } from "rxjs";
import { map } from "rxjs/operators";
import { TurnCacheService } from "../shared/turnCacheService";
import { AuthService } from "../shared/authService";
import { DiscourseInfo } from "../shared/discourseInfo";
import { UpdateService } from "../shared/updateService";
import { environment } from "../environments/environment";
import { RPC_INVOKE, RPC_TO_MAIN, RPC_TO_RENDERER } from "../rpcChannels";
import { GameComponent, gameTitleFor } from "./game.component";
import { PlayTurnState } from "../playTurn/playTurnState.service";
import { PydtSettingsData, PydtSettingsFactory } from "../shared/pydtSettings";
import { SafeMetadataLoader } from "../shared/safeMetadataLoader";

const POLL_INTERVAL: number = 600 * 1000;
const TOAST_INTERVAL: number = 14.5 * 60 * 1000;

interface GameWithYourTurn extends Game {
  yourTurn: boolean;
  hasSmackTalk: boolean;
}

@Component({
  selector: "pydt-home",
  templateUrl: "./home.component.html",
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [GameComponent],
})
export class HomeComponent implements OnInit, OnDestroy {
  private readonly userService = inject(UserService);
  private readonly http = inject(HttpClient);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly profileCache = inject(ProfileCacheService);
  private readonly turnCacheService = inject(TurnCacheService);
  private readonly authService = inject(AuthService);
  private readonly busyService = inject(BusyService);
  private readonly updateService = inject(UpdateService);
  private readonly playTurnState = inject(PlayTurnState);
  private readonly pydtSettingsFactory = inject(PydtSettingsFactory);
  private readonly metadataLoader = inject(SafeMetadataLoader);

  games: Game[];
  gamePlayerProfiles: SteamProfileMap = {};
  discourseInfo: DiscourseInfo;
  errorLoading = false;
  refreshDisabled = false;
  hasUnreadSmack = false;
  updateAvailable = false;
  private user: User;
  private settings!: PydtSettingsData;
  private timerSub: Subscription;
  private updateSub: Subscription;
  private settingsChangedSub: Subscription | null = null;
  private destroyed = false;
  private lastNotification: Date;
  private pollUrl: string;
  private iotConnected = false;
  private sortedTurns: GameWithYourTurn[];
  private yourTurns: GameWithYourTurn[];
  private navigationSubscription: Subscription;

  ngOnInit(): void {
    void this.init();
  }

  private async init(): Promise<void> {
    this.busyService.incrementBusy(true);

    try {
      if (!(await this.authService.isAuthenticated())) {
        await this.router.navigate(["/auth"]);
        return;
      }

      this.route.queryParamMap.subscribe(x => {
        if (x.has("errorLoading")) {
          this.errorLoading = true;
        }
      });

      // Force a refresh of the user data
      this.user = await this.authService.getUser(true);
      this.settings = await this.pydtSettingsFactory.getSettings();

      const $timer = timer(10, POLL_INTERVAL);

      this.timerSub = $timer.subscribe(() => {
        void this.safeLoadGames();
      });

      this.updateService.listen();

      this.updateSub = this.updateService.newVersion$.subscribe(version => {
        this.updateAvailable = !!version;
      });

      this.settingsChangedSub = this.pydtSettingsFactory.settingsChanged$.subscribe(() => {
        void this.pydtSettingsFactory.getSettings().then(settings => {
          this.settings = settings;
          void this.safeLoadGames();
        });
      });

      this.navigationSubscription = this.router.events.subscribe((e: unknown) => {
        // If reloading page reload user and games (could be changing user)
        if (e instanceof NavigationEnd) {
          void this.authService.getUser(true).then(user => {
            this.user = user;
            this.iotConnected = false;
            this.pollUrl = "";
            void this.safeLoadGames();
          });
        }
      });
    } finally {
      this.busyService.incrementBusy(false);
    }
  }

  ngOnDestroy(): void {
    this.lastNotification = null;
    if (this.timerSub) {
      this.timerSub.unsubscribe();
      this.timerSub = null;
    }

    if (this.navigationSubscription) {
      this.navigationSubscription.unsubscribe();
      this.navigationSubscription = null;
    }

    if (this.updateSub) {
      this.updateSub.unsubscribe();
      this.updateSub = null;
    }

    if (this.settingsChangedSub) {
      this.settingsChangedSub.unsubscribe();
      this.settingsChangedSub = null;
    }

    this.destroyed = true;

    window.pydtApi.ipc.removeAllListeners(RPC_TO_RENDERER.IOT_CONNECT);
    window.pydtApi.ipc.removeAllListeners(RPC_TO_RENDERER.IOT_ERROR);
    window.pydtApi.ipc.removeAllListeners(RPC_TO_RENDERER.IOT_MESSAGE);
  }

  refresh(): void {
    // Ask the API, like a restart does, rather than the cached game list (it can lag a change made
    // on the site, such as surrendering, forum #14520); this also gets a fresh poll URL
    this.pollUrl = "";
    void this.safeLoadGames();
    this.refreshDisabled = true;
    setTimeout(() => {
      this.refreshDisabled = false;
    }, 30000);
  }

  promptForUpdate(): void {
    this.updateService.promptForUpdate();
  }

  async clearSmack() {
    this.hasUnreadSmack = false;

    for (const turn of this.sortedTurns) {
      this.discourseInfo[turn.gameId] = turn.latestDiscoursePostNumber;
    }

    await DiscourseInfo.saveDiscourseInfo(this.discourseInfo);
    this.notifyMain();
  }

  async smackRead(gameId: string, postNumber: number): Promise<void> {
    this.discourseInfo[gameId] = postNumber;
    this.findUnreadSmack();
    await DiscourseInfo.saveDiscourseInfo(this.discourseInfo);
    this.notifyMain();
  }

  private notifyMain(): void {
    window.pydtApi.ipc.send(RPC_TO_MAIN.UPDATE_TURNS_AVAILABLE, {
      ready: true,
      count: this.yourTurns.length,
      hasUnreadSmack: this.hasUnreadSmack,
      games: this.yourTurns.map(game => ({
        id: game.gameId,
        name: game.displayName,
        gameType: game.gameType,
        flags: game.flags || [],
        updatedAt: game.updatedAt,
      })),
    });
  }

  async safeLoadGames(): Promise<void> {
    let count = 0;

    while (count < 3) {
      try {
        this.user = await this.authService.getUser(false);
        this.configureIot();
        await this.loadGames();
        this.errorLoading = false;
        return;
      } catch (err) {
        count++;

        // eslint-disable-next-line no-console
        console.error("Error polling user games...", err);

        if (count < 3) {
          await new Promise(p => setTimeout(p, 5000));
        }
      }
    }

    this.errorLoading = true;
  }

  // When the Civ6 autostart mod is not needed, we uninstall it to prevent
  // potentially changing game behavior when launching the game normally.
  private async revertStaleCiv6Autostart(turnsToNotify: Game[]): Promise<void> {
    if (turnsToNotify.some(x => x.gameType === "CIV6")) {
      return;
    }

    const civ6 = (await this.metadataLoader.loadMetadata())?.civGames.find(x => x.id === "CIV6");

    if (!civ6 || !this.settings) {
      return;
    }

    try {
      await window.pydtApi.ipc.invoke(RPC_INVOKE.CIV6_AUTOSTART_REVERT, {
        dataPath: this.settings.getDefaultDataPath(civ6),
        waitForExit: false,
      });
    } catch (err) {
      // Best-effort cleanup: if the Civ 6 data path can't be worked out (Rollbar #2634), skip it
      console.warn("Couldn't revert a stale Civ 6 autostart", err);
    }
  }

  async loadGames(): Promise<void> {
    let req: Observable<Game[]>;

    if (this.destroyed) {
      this.ngOnDestroy();
      return;
    }

    if (this.pollUrl) {
      req = this.http.get<Game[]>(this.pollUrl);
    } else {
      req = this.userService.games().pipe(
        map(games => {
          this.pollUrl = games.pollUrl;
          return games.data;
        }),
      );
    }

    this.discourseInfo = await DiscourseInfo.getDiscourseInfo();

    this.games = await req.toPromise();
    this.games.forEach(x => {
      x.gameType = x.gameType || "CIV6";
    });
    this.setSortedTurns();

    this.gamePlayerProfiles = await this.profileCache.getProfilesForGames(this.games);

    // Exclude turn 1, which just means the game needs to be created and has no turn uploaded yet
    const turnsToNotify = this.yourTurns.filter(x => (x.gameTurnRangeKey || 0) > 1);

    // Notify about turns available
    this.turnCacheService.updateGames(turnsToNotify);

    void this.revertStaleCiv6Autostart(turnsToNotify);

    if (this.settings?.autoPlay && turnsToNotify.length) {
      const nextGame = turnsToNotify[0];

      this.playTurnState.game = nextGame;
      this.playTurnState.gameTitle = gameTitleFor(nextGame);
      this.playTurnState.gamePlayerProfiles = this.gamePlayerProfiles;

      await this.router.navigate(["/playTurn"]);
      return;
    }

    // Notify about smack talk
    const smackTalk = this.findUnreadSmack();

    this.notifyMain();

    let notificationShown = false;

    if (!this.lastNotification || new Date().getTime() - this.lastNotification.getTime() > TOAST_INTERVAL) {
      if (turnsToNotify.length) {
        window.pydtApi.ipc.send(RPC_TO_MAIN.SHOW_NOTIFICATION, {
          title: "Play Your Damn Turn!",
          body: turnsToNotify.map(x => x.displayName).join(", "),
        });
        notificationShown = true;
      }

      if (smackTalk.length) {
        window.pydtApi.ipc.send(RPC_TO_MAIN.SHOW_NOTIFICATION, {
          title: "New Smack Talk Message!",
          body: smackTalk.join(", "),
        });
        notificationShown = true;
      }
    }

    if (notificationShown) {
      this.lastNotification = new Date();
    }
  }

  private findUnreadSmack() {
    // Notify about smack talk
    const result = this.games
      .filter(x => {
        const readPostNumber = this.discourseInfo[x.gameId] || 0;

        return DiscourseInfo.isNewSmackTalkPost(x, this.user, readPostNumber);
      })
      .map(x => x.displayName);

    this.hasUnreadSmack = !!result.length;

    return result;
  }

  configureIot(): void {
    if (this.iotConnected) {
      return;
    }

    if (!this.user) {
      return;
    }

    const env = environment.production ? "prod" : "dev";
    const topic = `/pydt/${env}/user/${this.user.steamId}/gameupdate`;

    window.pydtApi.ipc.receive(RPC_TO_RENDERER.IOT_CONNECT, () => {
      // eslint-disable-next-line no-console
      console.log("connected to IoT!");
    });

    window.pydtApi.ipc.receive(RPC_TO_RENDERER.IOT_ERROR, data => {
      // eslint-disable-next-line no-console
      console.error("IoT error...", data);
    });

    window.pydtApi.ipc.receive<{ topic: string }>(RPC_TO_RENDERER.IOT_MESSAGE, data => {
      // eslint-disable-next-line no-console
      console.log("received message from topic ", data.topic);
      void this.safeLoadGames();
    });

    window.pydtApi.ipc.send(RPC_TO_MAIN.START_IOT, {
      topic,
      accessKey: environment.iotClientAccessKey,
      secretKey: environment.iotClientSecretKey,
    });

    this.iotConnected = true;
  }

  setSortedTurns(): void {
    this.sortedTurns = this.games.map(game => ({
      ...game,
      yourTurn: !!game.inProgress && game.currentPlayerSteamId === this.user.steamId,
      hasSmackTalk: DiscourseInfo.isNewSmackTalkPost(game, this.user, this.discourseInfo[game.gameId] || 0),
    }));

    this.yourTurns = orderBy(
      this.sortedTurns.filter(x => x.yourTurn),
      [x => (x.flags || []).length, x => x.updatedAt],
      ["desc", "desc"],
    );

    const others = orderBy(
      difference(this.sortedTurns, this.yourTurns),
      [x => x.hasSmackTalk, x => x.updatedAt],
      ["desc", "desc"],
    );

    this.sortedTurns = [...this.yourTurns, ...others];
  }
}
