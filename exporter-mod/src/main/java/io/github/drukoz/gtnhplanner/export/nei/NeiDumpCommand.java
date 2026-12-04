package io.github.drukoz.gtnhplanner.export.nei;

import java.io.File;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

import net.minecraft.client.Minecraft;
import net.minecraft.command.CommandBase;
import net.minecraft.command.ICommandSender;
import net.minecraft.util.ChatComponentText;

import cpw.mods.fml.common.Loader;

/**
 * {@code /gtnhplanner-nei} (client only, registered when NotEnoughItems is loaded): dumps every NEI recipe
 * handler's recipes, its catalysts and their machines into {@code dumps/gtnhplanner-nei/<dumpId>/} inside the game
 * folder, in the format the planner loads ({@code nei-format.ts}). The dump runs on the client tick
 * ({@link NeiDumper}), so the game keeps running while it works.
 */
public final class NeiDumpCommand extends CommandBase {

    /** One dump at a time, for the whole game session. */
    private static final AtomicBoolean RUNNING = new AtomicBoolean();

    @Override
    public String getCommandName() {
        return "gtnhplanner-nei";
    }

    @Override
    public String getCommandUsage(ICommandSender sender) {
        return "/gtnhplanner-nei — dump every NEI recipe, its handler's machines and catalysts";
    }

    @Override
    public List<String> getCommandAliases() {
        return Collections.emptyList();
    }

    @Override
    public boolean canCommandSenderUseCommand(ICommandSender sender) {
        return true; // a client command: it only ever reaches the client's own command handler
    }

    @Override
    public void processCommand(ICommandSender sender, String[] args) {
        Minecraft mc = Minecraft.getMinecraft();
        if (mc.theWorld == null) {
            sender.addChatMessage(new ChatComponentText("GTNH planner NEI dump: open a single-player world first."));
            return;
        }
        if (!RUNNING.compareAndSet(false, true)) {
            sender.addChatMessage(new ChatComponentText("GTNH planner NEI dump: a dump is already running."));
            return;
        }
        String dumpId = NeiDumper.makeDumpId(Loader.instance().getActiveModList().size(),
            ZonedDateTime.now(ZoneOffset.UTC));
        File gameDir = mc.mcDataDir;
        NeiDumper dumper = new NeiDumper(gameDir, dumpId, sender);
        dumper.onFinished = () -> RUNNING.set(false);
        sender.addChatMessage(new ChatComponentText("GTNH planner NEI dump: started, id " + dumpId + "."));
        dumper.start();
    }

    @Override
    public List<String> addTabCompletionOptions(ICommandSender sender, String[] args) {
        return null;
    }
}
