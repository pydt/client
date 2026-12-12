import { Component, OnInit, inject, ChangeDetectionStrategy, computed, input, output, signal } from "@angular/core";
import { Router } from "@angular/router";
import { Game, GameService, SteamProfileMap, User, CivGame, CountdownUtility } from "pydt-shared";
import { SafeMetadataLoader } from "../shared/safeMetadataLoader";
import { PlayTurnState } from "../playTurn/playTurnState.service";
import { DiscourseInfo } from "../shared/discourseInfo";
import { RPC_TO_MAIN } from "../rpcChannels";
import { Observable, firstValueFrom } from "rxjs";
import { NgClass, AsyncPipe } from "@angular/common";
import { GamePlayersComponent } from "./gamePlayers.component";

export const gameTitleFor = (game: Game): string => {
  let result = game.displayName;

  if (game.flags?.length) {
    result += ` (${game.flags
      .map(x => {
        switch (x) {
          case "CIV6_CONGRESS_TURN":
            return "CONGRESS TURN!";
          default:
            return x;
        }
      })
      .join(", ")})`;
  }

  return result;
};

/**
 * True when everyone else in a running game has surrendered or been replaced by an AI, so the game is
 * effectively over for this player. Matches the website's "End Game" check on the game page. Not before
 * the first turn is uploaded: the api won't let anyone surrender then (the creator deletes the game instead).
 */
export const isGameOverFor = (game: Game, steamId: string | undefined): boolean =>
  !!game.inProgress &&
  game.gameTurnRangeKey > 1 &&
  !!steamId &&
  !game.players.some(x => !!x.steamId && x.steamId !== steamId && !x.hasSurrendered);

@Component({
  selector: "pydt-game",
  templateUrl: "./game.component.html",
  styleUrls: ["./game.component.css"],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [NgClass, GamePlayersComponent, AsyncPipe],
})
export class GameComponent implements OnInit {
  private router = inject(Router);
  private playTurnState = inject(PlayTurnState);
  private metadataLoader = inject(SafeMetadataLoader);
  private gameService = inject(GameService);

  readonly game = input.required<Game>();
  readonly user = input<User>();
  readonly gamePlayerProfiles = input<SteamProfileMap>();
  readonly yourTurn = input(false);
  readonly gameOver = input(false);
  readonly discoursePostNumber = input<number>();
  readonly smackRead = output<number>();
  readonly gameEnded = output<string>();

  readonly confirmingEnd = signal(false);
  readonly ending = signal(false);
  readonly endError = signal<string | undefined>(undefined);
  private readonly civGames = signal<CivGame[]>([]);

  readonly civGame = computed(() => this.civGames().find(x => x.id === this.game().gameType));
  readonly gameTitle = computed(() => gameTitleFor(this.game()));
  // The game is still waiting on this player, so they can play on against the AI if they want to
  readonly canPlayAnyway = computed(
    () => this.game().currentPlayerSteamId === this.user()?.steamId && this.game().gameTurnRangeKey > 1,
  );
  readonly newDiscoursePost = computed(() =>
    DiscourseInfo.isNewSmackTalkPost(this.game(), this.user(), this.discoursePostNumber() || 0),
  );

  readonly playText = computed(() => {
    const flags = this.game().flags;
    let flagText = "";

    if (flags?.length) {
      flagText = `(${flags
        .map(x => {
          switch (x) {
            case "CIV6_CONGRESS_TURN":
              return "Congress";
            default:
              return x;
          }
        })
        .join(", ")}) `;
    }

    return `Play Your Damn ${flagText}Turn!`;
  });

  lastTurnText$: Observable<string>;

  ngOnInit(): void {
    this.lastTurnText$ = CountdownUtility.lastTurnOrTimerExpires$(this.game());
    void this.init();
  }

  private async init(): Promise<void> {
    const metadata = await this.metadataLoader.loadMetadata();

    if (metadata) {
      this.civGames.set(metadata.civGames);
    }
  }

  playTurn(): void {
    this.playTurnState.game = this.game();
    this.playTurnState.gameTitle = this.gameTitle();
    this.playTurnState.gamePlayerProfiles = this.gamePlayerProfiles();
    void this.router.navigate(["/playTurn"]);
  }

  async endGame(): Promise<void> {
    this.ending.set(true);
    this.endError.set(undefined);

    try {
      // Surrendering as the last human is what ends the game (the website's End Game button does the same)
      await firstValueFrom(this.gameService.surrender(this.game().gameId, {}));
      this.gameEnded.emit(this.game().gameId);
    } catch (err) {
      console.error("Couldn't end game", err);
      this.endError.set("Couldn't end the game. Please try again, or end it from the website.");
      this.confirmingEnd.set(false);
    } finally {
      this.ending.set(false);
    }
  }

  openGameOnWeb(): void {
    window.pydtApi.ipc.send(RPC_TO_MAIN.OPEN_URL, `https://www.playyourdamnturn.com/game/${this.game().gameId}`);
  }

  readSmack(): void {
    const game = this.game();
    // With unread posts, jump to the first one the client hasn't shown yet (forum #9981). Otherwise
    // open the topic and let the forum pick the spot.
    const firstUnread = this.newDiscoursePost()
      ? Math.min((this.discoursePostNumber() || 0) + 1, game.latestDiscoursePostNumber)
      : undefined;

    window.pydtApi.ipc.send(
      RPC_TO_MAIN.OPEN_URL,
      `https://discourse.playyourdamnturn.com/t/${game.discourseTopicId}${firstUnread ? `/${firstUnread}` : ""}`,
    );
    this.smackRead.emit(game.latestDiscoursePostNumber);
  }
}
