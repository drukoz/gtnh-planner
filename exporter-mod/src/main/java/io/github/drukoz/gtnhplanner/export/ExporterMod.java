package io.github.drukoz.gtnhplanner.export;

import java.io.File;

import net.minecraftforge.client.ClientCommandHandler;
import net.minecraftforge.common.MinecraftForge;

import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;

import cpw.mods.fml.common.FMLCommonHandler;
import cpw.mods.fml.common.Loader;
import cpw.mods.fml.common.Mod;
import cpw.mods.fml.common.event.FMLInitializationEvent;
import cpw.mods.fml.common.event.FMLServerStartedEvent;
import cpw.mods.fml.relauncher.FMLLaunchHandler;
import io.github.drukoz.gtnhplanner.export.nei.NeiDumpCommand;
import io.github.drukoz.gtnhplanner.export.sections.StructureVisits;

/**
 * GTNH Planner exporter. Inert unless the JVM is started with {@code -Dgtnhplanner.exportDir=<absolute path>}: then it
 * exports the pack's items, fluids, recipes, machines and worldgen into that folder and stops the server
 * ({@link ExportTrigger}). Meant only for a throwaway copy of a server, never a live one.
 */
@Mod(
    modid = "gtnhplannerexport",
    name = "GTNH Planner Exporter",
    version = Tags.VERSION,
    acceptableRemoteVersions = "*",
    dependencies = "required-after:gregtech")
public class ExporterMod {

    public static final String MODID = "gtnhplannerexport";

    static final Logger LOG = LogManager.getLogger(MODID);

    /**
     * Registers the client NEI dump command on the client only, and only when NotEnoughItems is loaded: the command
     * class touches NEI and Minecraft client classes, which a dedicated server must never load.
     */
    @Mod.EventHandler
    public void onInit(FMLInitializationEvent e) {
        if (FMLLaunchHandler.side().isClient() && Loader.isModLoaded("NotEnoughItems")) {
            ClientCommandHandler.instance.registerCommand(new NeiDumpCommand());
        }
    }

    /**
     * Registers the export trigger and the hatch probe's StructureLib listener when {@code gtnhplanner.exportDir} is
     * set; does nothing otherwise.
     */
    @Mod.EventHandler
    public void onServerStarted(FMLServerStartedEvent e) {
        String dir = System.getProperty("gtnhplanner.exportDir");
        if (dir == null || dir.trim().isEmpty()) return;
        File exportDir = new File(dir.trim()).getAbsoluteFile();
        LOG.info("gtnhplanner.exportDir is set: exporting to {}", exportDir);
        FMLCommonHandler.instance().bus().register(new ExportTrigger(exportDir));
        // here, in an FML lifecycle event, the listener gets this mod's container; registering later logs an FML error
        MinecraftForge.EVENT_BUS.register(StructureVisits.INSTANCE);
    }
}
