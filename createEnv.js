var fs = require("fs");

const env = process.argv[2];

switch (env) {
  case "prod":
  case "dev":
    break;

  default:
    throw new Error("First arg to script must be dev or prod");
}

const environment = {
  production: env === "prod",
  // App version, and the platform this bundle was built on. Each release job builds
  // the UI separately, so Rollbar's code version (and the source maps CI uploads
  // for it) is "<version>-<platform>", e.g. 2.3.0-win32.
  version: JSON.parse(fs.readFileSync("app/package.json", "utf-8")).version,
  platform: process.platform,
  apiUrl: "https://api.playyourdamnturn.com",
  // AppSync Events API for live updates (api serverless.yml EventsDomainName)
  eventsDomain: "events.playyourdamnturn.com",
};

if (!environment.production) {
  try {
    environment.apiUrl = fs.readFileSync("../api-dev-url.txt", "utf-8").trim();
    console.log("Using " + environment.apiUrl + " for API URL!");
  } catch (Error) {
    console.log("There wasn't anything in ../api-dev-url.txt, using prod api url...");
  }
}

if (environment.apiUrl.includes("api-dev.")) {
  environment.eventsDomain = "events-dev.playyourdamnturn.com";
}

fs.writeFileSync("ui/environments/environment.build.ts", `export const environment = ${JSON.stringify(environment)};`);
