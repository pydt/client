import { HttpClient } from "@angular/common/http";
import { Component, OnDestroy, OnInit, inject, ChangeDetectionStrategy } from "@angular/core";
import { ActivatedRoute, NavigationEnd, Router } from "@angular/router";
import { difference, orderBy } from "lodash-es";
import { BusyService, Configuration, Game, ProfileCacheService, SteamProfileMap, User, UserService } from "pydt-shared";
import { Observable, Subscription, timer } from "rxjs";
import { map } from "rxjs/operators";
import { TurnCacheService } from "../shared/turnCacheService";
import { AuthService } from "../shared/authService";
import { DiscourseInfo } from "../shared/discourseInfo";
import { UpdateService } from "../shared/updateService";
import { EventsService } from "../shared/eventsService";
import { RPC_INVOKE, RPC_TO_MAIN } from "../rpcChannels";
import { GameComponent, gameTitleFor, isGameOverFor } from "./game.component";
import { PlayTurnState } from "../playTurn/playTurnState.service";
import { PydtSettingsData, PydtSettingsFactory } from "../shared/pydtSettings";
import { SafeMetadataLoader } from "../shared/safeMetadataLoader";

const POLL_INTERVAL: number = 600 * 1000;
const REMINDER_CHECK_INTERVAL: number = 60 * 1000;

// What we've already shown a notification for, for as long as the app runs (the home screen is recreated
// after playing a turn, so this can't live on the component). Every reload used to re-notify about any turn
// that was still waiting, which looked like "it's your turn" when nothing had changed (forum #9205).
// Turns map to when we last notified about them, for the optional "keep reminding me" setting.
const notifiedTurns = new Map<string, number>();
const notifiedSmackTalk = new Set<string>();

interface GameWithYourTurn extends Game {
  yourTurn: boolean;
  // Everyone else has left: no notifications or auto-play, and the card offers End Game instead
  gameOver: boolean;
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
  private readonly events = inject(EventsService);
  private readonly apiConfig = inject(Configuration);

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
  private reminderSub: Subscription;
  private waitingTurns: Game[] = [];
  private updateSub: Subscription;
  private settingsChangedSub: Subscription | null = null;
  private destroyed = false;
  private pollUrl: string;
  private eventsSub: Subscription;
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

      // Reminders for turns still waiting come from what's already loaded, so they don't wait for the next poll
      this.reminderSub = timer(REMINDER_CHECK_INTERVAL, REMINDER_CHECK_INTERVAL).subscribe(() => {
        this.notifyTurns(this.waitingTurns);
      });

      // Live updates (new turn, new smack talk) refresh right away; polling stays as the fallback
      this.eventsSub = this.events.events$.subscribe(() => {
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
    if (this.timerSub) {
      this.timerSub.unsubscribe();
      this.timerSub = null;
    }

    if (this.reminderSub) {
      this.reminderSub.unsubscribe();
      this.reminderSub = null;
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

    if (this.eventsSub) {
      this.eventsSub.unsubscribe();
      this.eventsSub = null;
    }

    this.events.disconnect();
    this.destroyed = true;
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
        this.connectEvents();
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

    this.waitingTurns = turnsToNotify;
    this.notifyTurns(turnsToNotify);

    const newSmackTalk = smackTalk.filter(x => !notifiedSmackTalk.has(`${x.gameId}:${x.latestDiscoursePostNumber}`));

    if (newSmackTalk.length) {
      window.pydtApi.ipc.send(RPC_TO_MAIN.SHOW_NOTIFICATION, {
        title: "New Smack Talk Message!",
        body: newSmackTalk.map(x => x.displayName).join(", "),
      });
      newSmackTalk.forEach(x => notifiedSmackTalk.add(`${x.gameId}:${x.latestDiscoursePostNumber}`));
    }
  }

  // Notifies about turns we haven't notified about yet, plus, with "keep reminding me" on, turns whose
  // last notification is older than the reminder interval.
  private notifyTurns(turns: Game[]): void {
    const now = Date.now();
    const reminderMs = this.settings?.turnReminder ? Math.max(1, this.settings.turnReminderMinutes) * 60 * 1000 : 0;
    const due = turns.filter(x => {
      const last = notifiedTurns.get(`${x.gameId}:${x.gameTurnRangeKey}`);

      return last === undefined || (reminderMs > 0 && now - last >= reminderMs);
    });

    if (!due.length) {
      return;
    }

    window.pydtApi.ipc.send(RPC_TO_MAIN.SHOW_NOTIFICATION, {
      title: "Play Your Damn Turn!",
      body: due.map(x => x.displayName).join(", "),
    });
    due.forEach(x => notifiedTurns.set(`${x.gameId}:${x.gameTurnRangeKey}`, now));
  }

  private findUnreadSmack(): Game[] {
    const result = this.games.filter(x => {
      const readPostNumber = this.discourseInfo[x.gameId] || 0;

      return DiscourseInfo.isNewSmackTalkPost(x, this.user, readPostNumber);
    });

    this.hasUnreadSmack = !!result.length;

    return result;
  }

  // Reconnects only if the user or token changed (switching users, logging in again)
  private connectEvents(): void {
    if (this.user) {
      this.events.connect(this.user.steamId, this.apiConfig.apiKeys?.Authorization);
    }
  }

  gameEnded(gameId: string): void {
    // The api's cached game list catches up a moment later, so drop the game here straight away
    this.games = this.games.filter(x => x.gameId !== gameId);
    this.setSortedTurns();
    this.notifyMain();
  }

  setSortedTurns(): void {
    this.sortedTurns = this.games.map(game => {
      const gameOver = isGameOverFor(game, this.user.steamId);

      return {
        ...game,
        yourTurn: !gameOver && !!game.inProgress && game.currentPlayerSteamId === this.user.steamId,
        gameOver,
        hasSmackTalk: DiscourseInfo.isNewSmackTalkPost(game, this.user, this.discourseInfo[game.gameId] || 0),
      };
    });

    this.yourTurns = orderBy(
      this.sortedTurns.filter(x => x.yourTurn),
      [x => (x.flags || []).length, x => x.updatedAt],
      ["desc", "desc"],
    );

    const others = orderBy(
      difference(this.sortedTurns, this.yourTurns),
      [x => x.gameOver, x => x.hasSmackTalk, x => x.updatedAt],
      ["desc", "desc", "desc"],
    );

    this.sortedTurns = [...this.yourTurns, ...others];
  }
}
