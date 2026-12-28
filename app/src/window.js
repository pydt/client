import open from "open";
import { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage } from "electron";
import * as path from "path";
import { default as windowStateKeeper } from "electron-window-state";
import { RPC_TO_MAIN, RPC_TO_RENDERER, RPC_INVOKE } from "./rpcChannels.js";
import { clearConfig, getConfig } from "./storage.js";
import { STORAGE_CONFIG } from "./storageConfig.js";

let win;
let forceQuit = false;
let appIcon;

let appIconGreen;
let appIconRed;
const DARWIN_ICON_SIZE = 20;

const initializeTrayIcons = () => {
  if (!appIconGreen || !appIconRed) {
    appIconGreen = nativeImage.createFromPath(path.join(__dirname, "../icon.png"));
    appIconRed = nativeImage.createFromPath(path.join(__dirname, "../icon_red.png"));

    // Resize icons on macOS
    if (process.platform === "darwin") {
      appIconGreen = appIconGreen.resize({ height: DARWIN_ICON_SIZE });
      appIconRed = appIconRed.resize({ height: DARWIN_ICON_SIZE });
    }
  }
};

ipcMain.handle(RPC_INVOKE.SET_FORCE_QUIT, (event, data) => (forceQuit = data));

// Windows only: the number of turns waiting on the taskbar icon, or a star for just unread smack talk.
// Windows draws these at 16x16, so there's only room for one digit. Our own images because
// app.setBadgeCount isn't documented for Windows, and draws a dark circle that's hard to see on a dark taskbar.
const setTaskbarOverlay = ({ count, hasUnreadSmack }) => {
  if (count > 0) {
    const image = count > 9 ? "badge-9-plus.png" : `badge-${count}.png`;
    win.setOverlayIcon(path.join(__dirname, "../badges", image), `${count} ${count === 1 ? "turn" : "turns"} waiting`);
  } else if (hasUnreadSmack) {
    win.setOverlayIcon(path.join(__dirname, "../star.png"), "Unread smack talk");
  } else {
    win.setOverlayIcon(null, "");
  }
};

ipcMain.on(RPC_TO_MAIN.UPDATE_TURNS_AVAILABLE, (event, turnState) => {
  const available = turnState.count > 0 || turnState.hasUnreadSmack;

  setTaskbarOverlay(turnState);

  // Number of turns waiting; 0 clears it. On macOS it's on the Dock icon (which stays there while the window
  // is hidden) and needs the user to allow notifications. On Linux it depends on the desktop. Skipped on
  // Windows, where it would replace the overlay set above.
  if (process.platform !== "win32") {
    app.setBadgeCount(turnState.count);
  }

  if (appIcon) {
    initializeTrayIcons();
    // Red if available to grab attention, the normal icon is green
    appIcon.setImage(available ? appIconRed : appIconGreen);
  }
});

const buildTrayMenu = () =>
  Menu.buildFromTemplate([
    {
      label: win.isVisible() ? "Hide Client" : "Show Client",
      click: () => {
        if (win.isVisible()) {
          win.hide();
        } else {
          win.show();
        }
      },
    },
    {
      label: "Exit",
      click: () => {
        forceQuit = true;
        app.quit();
      },
    },
  ]);

const updateMenu = async () => {
  const config = await getConfig("configData");

  // Initialize icon images with electron's nativeImage
  initializeTrayIcons();

  if (!appIcon) {
    appIcon = new Tray(appIconGreen);
    appIcon.setToolTip("Play Your Damn Turn Client");
    appIcon.on("double-click", () => {
      win.show();
    });

    // macOS doesn't always send the window's show/hide events, which left the menu saying "Hide Client"
    // for a hidden window. Build it on each click so it's always right.
    if (process.platform === "darwin") {
      const openTrayMenu = () => appIcon.popUpContextMenu(buildTrayMenu());
      appIcon.on("click", openTrayMenu);
      appIcon.on("right-click", openTrayMenu);
    }
  }

  // macOS builds the menu when the icon is clicked instead (see above)
  if (process.platform !== "darwin") {
    appIcon.setContextMenu(buildTrayMenu());
  }

  const aboutClick = () => {
    win.show();
    win.webContents.send(RPC_TO_RENDERER.SHOW_ABOUT_MODAL, app.getVersion());
  };

  const settingsClick = () => {
    win.show();
    win.webContents.send(RPC_TO_RENDERER.SHOW_SETTINGS_MODAL);
  };

  const menuTemplate = [
    {
      label: "Options",
      submenu: [
        {
          label: "About",
          click: aboutClick,
        },
        {
          label: "Settings",
          click: settingsClick,
        },
        {
          label: "Quit",
          click: () => {
            forceQuit = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: "Debug",
      submenu: [
        {
          label: "Toggle Developer Tools",
          accelerator: process.platform === "darwin" ? "Alt+Command+I" : "Ctrl+Shift+I",
          click: (item, focusedWindow) => {
            if (focusedWindow) {
              focusedWindow.webContents.toggleDevTools();
            }
          },
        },
        {
          label: "Clear Storage",
          click: async () => {
            await clearConfig();
            win.reload();
          },
        },
      ],
    },
    ...(config?.allTokens?.length
      ? [
          {
            label: "User",
            submenu: [
              ...config.allTokens.map(curToken => ({
                label: curToken.name,
                type: "radio",
                checked: curToken.token === config.token,
                click: () => win.webContents.send(RPC_TO_RENDERER.SET_USER, curToken.token),
              })),
              {
                label: "Add New User",
                click: () => win.webContents.send(RPC_TO_RENDERER.NEW_USER),
              },
            ],
          },
        ]
      : []),
    {
      label: "Donate!",
      click: () => {
        open("https://patreon.com/pydt");
      },
    },
  ];

  if (process.platform === "darwin") {
    menuTemplate.unshift(
      {
        label: app.getName(),
        submenu: [
          { label: "About", click: aboutClick },
          { label: "Settings", click: settingsClick },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "Edit",
        submenu: [{ role: "cut" }, { role: "copy" }, { role: "paste" }],
      },
    );
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));
};

ipcMain.on(RPC_TO_MAIN.UPDATE_USERS, () => {
  updateMenu();
});

export const getAppIcon = () => appIcon;

export const getWindow = () => win;

export const createWindow = async () => {
  if (!win) {
    // Create the browser window.
    const mainWindowState = windowStateKeeper({
      defaultWidth: 500,
      defaultHeight: 350,
    });

    const settings = await getConfig(STORAGE_CONFIG.SETTINGS);

    win = new BrowserWindow({
      show: !settings?.startHidden,
      width: mainWindowState.width,
      height: mainWindowState.height,
      icon: path.join(__dirname, "../icon.png"),
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        sandbox: false,
      },
    });

    mainWindowState.manage(win);

    // and load the index.html of the app.
    win.loadURL(`file://${__dirname}/../ui_compiled/index.html`);

    app.on("before-quit", () => {
      forceQuit = true;
    });

    win.on("close", e => {
      if (!forceQuit) {
        e.preventDefault();
        win.hide();
        e.returnValue = false;
      }
    });

    win.on("show", updateMenu);
    win.on("hide", updateMenu);
    win.on("minimize", updateMenu);
    win.on("maximize", updateMenu);
    win.on("unmaximize", updateMenu);
    win.on("restore", updateMenu);

    // Emitted when the window is closed.
    win.on("closed", () => {
      // Dereference the window object, usually you would store windows
      // in an array if your app supports multi windows, this is the time
      // when you should delete the corresponding element.
      win = null;
    });

    updateMenu();
  }

  return win;
};

export const forceShowWindow = () => {
  if (win) {
    win.setAlwaysOnTop(true);
    win.show();
    win.focus();
    win.setAlwaysOnTop(false);
  }
};
