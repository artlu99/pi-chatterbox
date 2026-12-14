/**
 * Chat-platform SDKs that are still only templates load dynamically, when their channel is
 * chosen, and are not project dependencies. Declaring them as `any` keeps `tsc --noEmit`
 * clean until the channel is decided and the SDK is installed.
 *
 * discord.js is NOT here on purpose: it is a real dependency, and an ambient declaration
 * would turn every `discord.js` import into `any` and switch off its type checking.
 */
declare module "telegraf";
declare module "@slack/bolt";
