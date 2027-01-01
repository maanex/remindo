import "cordo/components"
import { Cordo } from "cordo/core"
import { useWithDiscordJs } from "cordo/plugin/djs"
import { Client, Events, GatewayIntentBits, Partials } from "discord.js"
import { initReminders } from "./services/reminders"
import { initTasks } from "./services/tasks"
import { handleChatMessage } from "./listeners/chat-commands"
import { initTempVoice } from "./services/temp-voice"
import { handleChannelDelete, handleVoiceStateUpdate } from "./listeners/temp-voice"
import { initBackup } from "./services/backup"
import { initXkcd } from "./services/xkcd"
import { Emojis } from "./services/emojis"
import { initServer } from "./server"

await Cordo.mountCordo({
  client: {
    id: String(process.env.CLIENT_ID),
    token: String(process.env.DISCORD_API_KEY),
  }
});
await Cordo.syncCommands();
Emojis.load();
await Emojis.sync(String(process.env.CLIENT_ID), String(process.env.DISCORD_API_KEY));

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [
    Partials.Channel,
  ],
});

useWithDiscordJs(client);
client.on(Events.MessageCreate, handleChatMessage);
client.on(Events.VoiceStateUpdate, handleVoiceStateUpdate);
client.on(Events.ChannelDelete, handleChannelDelete);

client.once(Events.ClientReady, () => {
  console.log(`Logged in as ${client.user?.tag}`);
  initReminders(client);
  initTasks();
  initTempVoice(client);
  initBackup();
  initXkcd();
});

initServer();

client.login(process.env.DISCORD_API_KEY)

