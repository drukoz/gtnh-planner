package io.github.drukoz.gtnhplanner.export.nei;

import java.io.BufferedWriter;
import java.io.Closeable;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.lang.invoke.MethodHandle;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.temporal.ChronoUnit;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.zip.GZIPOutputStream;

import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;

import net.minecraft.command.ICommandSender;
import net.minecraft.item.ItemStack;
import net.minecraft.util.ChatComponentText;
import net.minecraftforge.fluids.Fluid;
import net.minecraftforge.fluids.FluidRegistry;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.oredict.OreDictionary;

import com.google.gson.stream.JsonWriter;

import cpw.mods.fml.common.FMLCommonHandler;
import cpw.mods.fml.common.Loader;
import cpw.mods.fml.common.ModContainer;
import cpw.mods.fml.common.eventhandler.EventPriority;
import cpw.mods.fml.common.eventhandler.SubscribeEvent;
import cpw.mods.fml.common.gameevent.TickEvent.ClientTickEvent;
import cpw.mods.fml.common.gameevent.TickEvent.Phase;
import cpw.mods.fml.common.registry.GameData;

import codechicken.nei.ItemList;
import codechicken.nei.PositionedStack;
import codechicken.nei.recipe.GuiCraftingRecipe;
import codechicken.nei.recipe.ICraftingHandler;
import codechicken.nei.recipe.TemplateRecipeHandler;

import io.github.drukoz.gtnhplanner.export.Reflect;
import io.github.drukoz.gtnhplanner.export.Tags;

/**
 * One {@code /gtnhplanner-nei} run: a client state machine that walks the FML client tick, so the game never stalls.
 * It waits for NEI's item list, reads every crafting handler (all recipes through its own overlay id, per item
 * through {@code getRecipeHandler("item", stack)} for the handlers that return none), reads each handler's
 * catalysts and GregTech rates reflectively, and writes the dump directory (nei-format.ts) into a temporary folder
 * that is renamed into place when complete.
 *
 * <p>
 * Everything is ordered for reproducibility: handlers by id, each handler's recipes by canonical JSON line, items
 * by first use, machines by item index, ores and fluids by name. Two dumps of one pack give the same bytes, down to
 * the {@code manifest.json} warnings, which are recorded in run order. A handler that throws is skipped with a
 * warning; the dump goes on.
 */
public final class NeiDumper {

    static final Logger LOG = LogManager.getLogger("gtnhplannerexport-nei");

    /** Work on this tick stops after this much time, keeping the tick short. */
    private static final long TICK_BUDGET_NANOS = 60_000_000L;
    /** A chat line about the wait, the scan, and the write at most every this many ticks. */
    private static final int CHAT_PERIOD_TICKS = 100;
    private static final int MAX_WARNINGS = 500;
    private static final DateTimeFormatter STAMP = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss", Locale.ROOT);

    /** Where the dump goes: {@code <gameDir>/dumps/gtnhplanner-nei/<dumpId>/}. */
    public static File dumpRoot(File gameDir) {
        return new File(new File(gameDir, "dumps"), "gtnhplanner-nei");
    }

    /** {@code <active mod count>-<yyyyMMdd-HHmmss>}, UTC. */
    public static String makeDumpId(int modCount, ZonedDateTime now) {
        return modCount + "-" + STAMP.format(now.withZoneSameInstant(ZoneOffset.UTC));
    }

    private static final class HandlerRef {

        final String id;
        final String mod;
        final String handlerClass;
        final String dn;
        final String gtMap;
        final int energy;
        final TemplateRecipeHandler handler;
        final String overlayId;
        final List<Integer> catalysts = new ArrayList<>();
        final TreeSet<String> recipeTexts = new TreeSet<>();
        int harvestFailures;
        String firstHarvestFailure;

        HandlerRef(String id, String mod, TemplateRecipeHandler handler) {
            this.id = id;
            this.mod = mod;
            this.handler = handler;
            this.handlerClass = handler.getClass().getName();
            this.overlayId = handler.getOverlayIdentifier();
            String name;
            try {
                name = handler.getRecipeName();
            } catch (Throwable t) {
                name = null;
            }
            this.dn = name;
            this.gtMap = GtReflect.mapNameOf(handler);
            this.energy = this.gtMap != null ? 1 : 0;
        }
    }

    /** One handler's recipes, asked with its own overlay id. */
    private static final class OverlayWork {

        final HandlerRef handler;

        OverlayWork(HandlerRef handler) {
            this.handler = handler;
        }
    }

    /** A slice of one handler's per-item pass: scan {@code items} from {@code cursor}. */
    private static final class ItemWork {

        final HandlerRef handler;
        int cursor;

        ItemWork(HandlerRef handler, int cursor) {
            this.handler = handler;
            this.cursor = cursor;
        }
    }

    private enum PhaseName {
        WAIT_ITEMS,
        PREPARE,
        SCAN,
        WRITE,
        DONE
    }

    private final File tmpDir;
    private final File outDir;
    private final String dumpId;
    private final ICommandSender sender;
    private final List<String> warnings = new ArrayList<>();
    private final NeiItems items = new NeiItems();
    /** Catalyst items in first-use order: variant key → item index. */
    private final Map<String, Integer> machines = new LinkedHashMap<>();
    private final List<HandlerRef> handlers = new ArrayList<>();
    private final Deque<Object> queue = new ArrayDeque<>();

    /** Run when the dump ends, well or ill ({@link NeiDumpCommand} frees its running flag through it). */
    public Runnable onFinished;

    private PhaseName phase = PhaseName.WAIT_ITEMS;
    private int ticks;
    private int scannedHandlers;
    private long writtenRecipes;
    private long warningTotal;
    private MethodHandle catalystsMethod; // RecipeCatalysts.getRecipeCatalysts(IRecipeHandler)
    private MethodHandle handlerInfoModMethod; // GuiRecipeTab.getHandlerInfo(IRecipeHandler) then HandlerInfo.getModId
    private MethodHandle handlerInfoGetModId;
    private boolean handlerInfoModProbeFailed;
    private boolean prepared;
    private boolean finishedRun;

    public NeiDumper(File gameDir, String dumpId, ICommandSender sender) {
        this.dumpId = dumpId;
        this.sender = sender;
        File root = dumpRoot(gameDir);
        this.outDir = new File(root, dumpId);
        this.tmpDir = new File(root, ".tmp-" + dumpId);
    }

    public File outDir() {
        return outDir;
    }

    /** Called by {@link NeiDumpCommand}: this instance owns the FML bus registration until the dump ends. */
    public void start() {
        FMLCommonHandler.instance().bus().register(this);
    }

    @SubscribeEvent(priority = EventPriority.LOW)
    public void onClientTick(ClientTickEvent e) {
        if (e.phase != Phase.END || phase == PhaseName.DONE) return;
        ticks++;
        try {
            step();
        } catch (Throwable t) {
            fail(t);
        }
    }

    private void step() throws IOException {
        long deadline = System.nanoTime() + TICK_BUDGET_NANOS;
        switch (phase) {
            case WAIT_ITEMS: {
                if (itemListReady()) {
                    phase = PhaseName.PREPARE;
                } else if (ticks % CHAT_PERIOD_TICKS == 0) {
                    chat("GTNH planner NEI dump: waiting for NEI's item list (" + ticks / 20 + "s)");
                }
                return;
            }
            case PREPARE: {
                prepare();
                phase = PhaseName.SCAN;
                return;
            }
            case SCAN: {
                while (!queue.isEmpty() && System.nanoTime() < deadline) {
                    Object work = queue.poll();
                    if (work instanceof OverlayWork) runOverlay((OverlayWork) work, deadline);
                    else runItems((ItemWork) work, deadline);
                }
                if (queue.isEmpty()) {
                    phase = PhaseName.WRITE;
                    chat("GTNH planner NEI dump: scanning done, " + totalRecipes() + " recipes. Writing…");
                } else if (ticks % CHAT_PERIOD_TICKS == 0) {
                    chat("GTNH planner NEI dump: handler " + scannedHandlers + "/" + handlers.size() + ", "
                        + totalRecipes() + " recipes");
                }
                return;
            }
            case WRITE: {
                writeAll();
                phase = PhaseName.DONE;
                finish();
                chat("GTNH planner NEI dump written to " + outDir.getAbsolutePath() + " (" + totalRecipes()
                    + " recipes, " + items.size() + " items, " + warningTotal + " warnings)");
                return;
            }
            default:
        }
    }

    private boolean itemListReady() {
        try {
            return ItemList.loadFinished && ItemList.items != null && !ItemList.items.isEmpty();
        } catch (Throwable t) {
            return false;
        }
    }

    // ---- prepare: enumerate handlers, their ids, catalysts and machines ----

    private void prepare() {
        if (prepared) return;
        prepared = true;
        List<ICraftingHandler> registered;
        synchronized (GuiCraftingRecipe.craftinghandlers) {
            registered = new ArrayList<>(GuiCraftingRecipe.craftinghandlers);
        }
        for (ICraftingHandler h : registered) {
            if (!(h instanceof TemplateRecipeHandler)) {
                warn("handler " + h.getClass().getName() + ": not a TemplateRecipeHandler, skipped");
                continue;
            }
            TemplateRecipeHandler t = (TemplateRecipeHandler) h;
            String mod = modIdOf(t);
            HandlerRef ref = new HandlerRef(NeiNamespace.id(mod, safeOverlay(t), t.getClass()), mod, t);
            handlers.add(ref);
        }
        Collections.sort(handlers, (a, b) -> a.id.compareTo(b.id));
        for (HandlerRef ref : handlers) {
            try {
                for (PositionedStack cat : catalystStacks(ref.handler)) {
                    ItemStack stack = cat == null ? null : cat.item;
                    if (stack == null || stack.getItem() == null) continue;
                    int idx = intern(stack);
                    ref.catalysts.add(idx);
                    machines.put(NeiItems.keyOf(registryId(stack), stack), idx);
                }
            } catch (Throwable t) {
                warn("handler " + ref.id + " catalysts: " + t);
            }
        }
        for (HandlerRef ref : handlers) queue.add(new OverlayWork(ref));
        chat("GTNH planner NEI dump: " + handlers.size() + " handlers, " + ItemList.items.size() + " items.");
    }

    private static String safeOverlay(TemplateRecipeHandler t) {
        try {
            return t.getOverlayIdentifier();
        } catch (Throwable e) {
            return null;
        }
    }

    /**
     * The mod of a handler: GTNH NEI's {@code HandlerInfo} modId when present, else the mod whose jar holds the
     * handler's class, else unknown. Read reflectively so an NEI without {@code HandlerInfo} still dumps.
     */
    private String modIdOf(TemplateRecipeHandler handler) {
        String mod = handlerInfoModId(handler);
        if (mod != null && !mod.isEmpty()) return mod;
        mod = jarModId(handler.getClass());
        return mod != null ? mod : NeiNamespace.UNKNOWN;
    }

    private String handlerInfoModId(TemplateRecipeHandler handler) {
        if (handlerInfoModProbeFailed) return null;
        try {
            if (handlerInfoModMethod == null) {
                Class<?> handlerInfo = Reflect.load("codechicken.nei.recipe.HandlerInfo");
                handlerInfoModMethod = Reflect.staticMethod(
                    Reflect.load("codechicken.nei.recipe.GuiRecipeTab"),
                    "getHandlerInfo",
                    handlerInfo,
                    Reflect.load("codechicken.nei.recipe.IRecipeHandler"));
                handlerInfoGetModId = Reflect.method(handlerInfo, "getModId", String.class);
            }
            Object info = Reflect.invoke(handlerInfoModMethod, handler);
            if (info == null) return null;
            return (String) Reflect.invoke(handlerInfoGetModId, info);
        } catch (Throwable t) {
            handlerInfoModProbeFailed = true; // an NEI without HandlerInfo: fall back to the jar from now on
            return null;
        }
    }

    private static String jarModId(Class<?> handlerClass) {
        try {
            java.security.CodeSource src = handlerClass.getProtectionDomain().getCodeSource();
            if (src == null || src.getLocation() == null) return null;
            String jar = new File(src.getLocation().toURI()).getName();
            for (ModContainer mod : Loader.instance().getActiveModList()) {
                File source = mod.getSource();
                if (source != null && source.getName().equals(jar)) return mod.getModId();
            }
        } catch (Throwable t) {
            // fall through
        }
        return null;
    }

    /** The handler's catalyst list, reflectively: an NEI without it has none. */
    @SuppressWarnings("unchecked")
    private List<PositionedStack> catalystStacks(TemplateRecipeHandler handler) {
        try {
            if (catalystsMethod == null) {
                Class<?> cats = Reflect.load("codechicken.nei.recipe.RecipeCatalysts");
                catalystsMethod = Reflect.staticMethod(
                    cats,
                    "getRecipeCatalysts",
                    List.class,
                    Reflect.load("codechicken.nei.recipe.IRecipeHandler"));
            }
            Object list = Reflect.invoke(catalystsMethod, handler);
            return list instanceof List ? (List<PositionedStack>) list : Collections.<PositionedStack>emptyList();
        } catch (Throwable t) {
            return Collections.emptyList();
        }
    }

    // ---- scan: one work unit per queue step, per-item passes sliced by the tick budget ----

    private void runOverlay(OverlayWork work, long deadline) {
        HandlerRef ref = work.handler;
        if (ref.overlayId != null) {
            try {
                ICraftingHandler loaded = ref.handler.getRecipeHandler(ref.overlayId);
                harvest(ref, loaded);
            } catch (Throwable t) {
                warn("handler " + ref.id + " (overlay " + ref.overlayId + "): " + t);
            }
        }
        if (ref.recipeTexts.isEmpty()) {
            queue.add(new ItemWork(ref, 0)); // no all-recipes answer: ask per item
        } else {
            scannedHandlers++;
        }
    }

    private void runItems(ItemWork work, long deadline) {
        HandlerRef ref = work.handler;
        List<ItemStack> panel = ItemList.items;
        int i = work.cursor;
        for (; i < panel.size(); i++) {
            if (i > work.cursor && System.nanoTime() > deadline) break;
            ItemStack stack = panel.get(i);
            if (stack == null || stack.getItem() == null) continue;
            try {
                ICraftingHandler loaded = ref.handler.getRecipeHandler("item", stack);
                harvest(ref, loaded);
            } catch (Throwable t) {
                if (ref.harvestFailures == 0) warn("handler " + ref.id + " (item scan): " + t);
            }
        }
        if (i < panel.size()) {
            work.cursor = i;
            queue.add(work);
        } else {
            scannedHandlers++;
        }
    }

    private void harvest(HandlerRef ref, ICraftingHandler loaded) {
        if (!(loaded instanceof TemplateRecipeHandler)) return;
        List<TemplateRecipeHandler.CachedRecipe> recipes = ((TemplateRecipeHandler) loaded).arecipes;
        if (recipes == null) return;
        for (TemplateRecipeHandler.CachedRecipe cr : recipes) {
            if (cr == null) continue;
            try {
                ref.recipeTexts.add(recipeJson(ref, cr));
            } catch (Throwable t) {
                ref.harvestFailures++;
                if (ref.firstHarvestFailure == null) ref.firstHarvestFailure = String.valueOf(t);
            }
        }
        if (ref.harvestFailures > 0) {
            warn("handler " + ref.id + ": " + ref.harvestFailures + " recipes failed, first: "
                + ref.firstHarvestFailure);
            ref.harvestFailures = 0;
        }
    }

    /** One cached recipe's canonical line, read through the CachedRecipe API and the slot rules only. */
    private String recipeJson(HandlerRef ref, TemplateRecipeHandler.CachedRecipe cr) {
        List<NeiSlots.RawSlot> in = rawSlots(cr.getIngredients(), true);
        List<NeiSlots.RawSlot> out = new ArrayList<>();
        addRaw(out, cr.getResult(), false);
        addRaw(out, cr.getOtherStacks(), false);
        NeiSlots.RecipeSlots slots = NeiSlots.assemble(in, out, Collections.<NeiSlots.RawSlot>emptyList());
        return NeiJson.recipe(ref.id, slots, GtReflect.ratesOf(cr));
    }

    private List<NeiSlots.RawSlot> rawSlots(List<PositionedStack> stacks, boolean withAlts) {
        List<NeiSlots.RawSlot> out = new ArrayList<>();
        addRaw(out, stacks, withAlts);
        return out;
    }

    private void addRaw(List<NeiSlots.RawSlot> out, PositionedStack ps, boolean withAlts) {
        if (ps == null) return;
        ItemStack primary = primaryOf(ps);
        if (primary == null) return;
        int chance = ps.getChance();
        NeiSlots.FluidRef fluid = NeiSlots.fluidOf(primary);
        if (fluid != null) {
            out.add(NeiSlots.RawSlot.fluid(fluid.name, fluid.litres, chance));
            return;
        }
        int index = intern(primary);
        String container = NeiSlots.containerFluidOf(primary);
        if (container != null) {
            out.add(NeiSlots.RawSlot.container(index, primary.stackSize, chance, container));
            return;
        }
        List<NeiSlots.RawSlot> alts = new ArrayList<>();
        if (withAlts && ps.items != null) {
            TreeSet<String> seen = new TreeSet<>();
            seen.add(NeiItems.keyOf(registryId(primary), primary));
            for (ItemStack alt : ps.items) {
                if (alt == null || alt.getItem() == null || alt == primary) continue;
                NeiSlots.FluidRef af = NeiSlots.fluidOf(alt);
                if (af != null) continue; // fluid permutations are not item alternatives
                String key = NeiItems.keyOf(registryId(alt), alt);
                if (!seen.add(key)) continue;
                alts.add(NeiSlots.RawSlot.item(intern(alt), alt.stackSize, NeiSlots.CHANCE_FULL, null));
            }
        }
        out.add(NeiSlots.RawSlot.item(index, primary.stackSize, chance, alts));
    }

    private void addRaw(List<NeiSlots.RawSlot> out, List<PositionedStack> stacks, boolean withAlts) {
        if (stacks == null) return;
        for (PositionedStack ps : stacks) addRaw(out, ps, withAlts);
    }

    /** The stack a slot shows: its first permutation (stable within one pack, and what its name reads as). */
    private static ItemStack primaryOf(PositionedStack ps) {
        if (ps.items != null) {
            for (ItemStack s : ps.items) {
                if (s != null && s.getItem() != null) return s;
            }
        }
        return ps.item != null && ps.item.getItem() != null ? ps.item : null;
    }

    // ---- write: every file of the dump, then the atomic rename ----

    private void writeAll() throws IOException {
        if (tmpDir.exists()) deleteTree(tmpDir);
        if (!tmpDir.mkdirs() && !tmpDir.isDirectory()) throw new IOException("cannot create " + tmpDir);
        int fluidLines = writeFluids();
        int oreLines = writeOredict();
        int recipeLines = writeRecipes();
        writeItems();
        writeHandlers();
        writeMachines();
        writeManifest(fluidLines, oreLines, recipeLines);
        if (!tmpDir.renameTo(outDir)) {
            // same filesystem, so a plain rename; if the OS refuses, try the NIO move before giving up
            java.nio.file.Files.move(tmpDir.toPath(), outDir.toPath());
        }
    }

    private static void deleteTree(File dir) {
        File[] kids = dir.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        dir.delete();
    }

    /** {@code fluids.jsonl.gz}: every registered fluid, sorted by name. */
    private int writeFluids() throws IOException {
        Map<String, Fluid> registered = FluidRegistry.getRegisteredFluids();
        List<String> names = new ArrayList<>(registered.keySet());
        Collections.sort(names);
        int lines = 0;
        try (Lines file = new Lines(new File(tmpDir, "fluids.jsonl.gz"))) {
            JsonWriter w = file.j();
            for (String name : names) {
                Fluid f = registered.get(name);
                w.beginObject();
                w.name("id").value(name);
                String dn = null;
                try {
                    dn = new FluidStack(f, 1).getLocalizedName();
                } catch (Throwable t) {
                    warn("fluid " + name + " name: " + t);
                }
                w.name("dn").value(dn);
                int temp = 300;
                boolean gas = false;
                try {
                    temp = f.getTemperature();
                    gas = f.isGaseous();
                } catch (Throwable t) {
                    warn("fluid " + name + " state: " + t);
                }
                w.name("temp").value(temp);
                w.name("gas").value(gas);
                w.endObject();
                file.line();
                lines++;
            }
        }
        return lines;
    }

    /** {@code oredict.jsonl.gz}: every ore name among the dumped items, sorted; indices ascending. */
    private int writeOredict() throws IOException {
        Map<String, List<Integer>> byOre = new TreeMap<>();
        for (int i = 0; i < items.size(); i++) {
            NeiItems.Entry e = items.get(i);
            int[] ids;
            try {
                ids = OreDictionary.getOreIDs(e.stack);
            } catch (Throwable t) {
                warn("item " + e.id + "@" + e.meta + " ore ids: " + t);
                continue;
            }
            for (int oid : ids) {
                String name = OreDictionary.getOreName(oid);
                List<Integer> list = byOre.get(name);
                if (list == null) byOre.put(name, list = new ArrayList<>());
                list.add(i);
            }
        }
        int lines = 0;
        try (Lines file = new Lines(new File(tmpDir, "oredict.jsonl.gz"))) {
            JsonWriter w = file.j();
            for (Map.Entry<String, List<Integer>> e : byOre.entrySet()) {
                w.beginObject();
                w.name("ore").value(e.getKey());
                w.name("items").beginArray();
                for (int idx : e.getValue()) w.value(idx);
                w.endArray();
                w.endObject();
                file.line();
                lines++;
            }
        }
        return lines;
    }

    /** {@code nei-recipes.jsonl.gz}: handlers in id order, each handler's recipes by canonical line. */
    private int writeRecipes() throws IOException {
        int lines = 0;
        try (Lines file = new Lines(new File(tmpDir, "nei-recipes.jsonl.gz"))) {
            for (HandlerRef ref : handlers) {
                for (String text : ref.recipeTexts) {
                    file.raw(text);
                    lines++;
                }
                writtenRecipes = lines;
            }
        }
        return lines;
    }

    /** {@code items.jsonl.gz}: the table in index (first-use) order. */
    private void writeItems() throws IOException {
        try (Lines file = new Lines(new File(tmpDir, "items.jsonl.gz"))) {
            JsonWriter w = file.j();
            for (int i = 0; i < items.size(); i++) {
                NeiItems.Entry e = items.get(i);
                String dn = null;
                try {
                    dn = e.stack.getDisplayName();
                } catch (Throwable t) {
                    warn("item " + e.id + "@" + e.meta + " name: " + t);
                }
                List<String> od = null;
                try {
                    int[] ids = OreDictionary.getOreIDs(e.stack);
                    if (ids.length > 0) {
                        od = new ArrayList<>(ids.length);
                        for (int oid : ids) od.add(OreDictionary.getOreName(oid));
                        Collections.sort(od);
                    }
                } catch (Throwable t) {
                    warn("item " + e.id + "@" + e.meta + " ore names: " + t);
                }
                w.beginObject();
                w.name("i").value(i);
                w.name("id").value(e.id);
                w.name("m").value(e.meta);
                if (e.nbt != null) w.name("nbt").value(e.nbt);
                w.name("dn").value(dn);
                if (od != null) {
                    w.name("od").beginArray();
                    for (String name : od) w.value(name);
                    w.endArray();
                }
                w.endObject();
                file.line();
            }
        }
    }

    /** {@code nei-handlers.jsonl.gz}: sorted by id. */
    private void writeHandlers() throws IOException {
        try (Lines file = new Lines(new File(tmpDir, "nei-handlers.jsonl.gz"))) {
            JsonWriter w = file.j();
            for (HandlerRef ref : handlers) {
                w.beginObject();
                w.name("id").value(ref.id);
                w.name("handler").value(ref.handlerClass);
                w.name("mod").value(ref.mod);
                w.name("dn").value(ref.dn);
                if (ref.gtMap != null) w.name("gtMap").value(ref.gtMap);
                w.name("energy").value(ref.energy);
                w.name("catalysts").beginArray();
                for (int idx : ref.catalysts) w.value(idx);
                w.endArray();
                w.name("recipes").value(ref.recipeTexts.size());
                w.endObject();
                file.line();
            }
        }
    }

    /** {@code nei-machines.jsonl.gz}: one line per distinct catalyst, in item-index order. */
    private void writeMachines() throws IOException {
        List<Map.Entry<String, Integer>> list = new ArrayList<>(machines.entrySet());
        Collections.sort(list, (a, b) -> Integer.compare(a.getValue(), b.getValue()));
        try (Lines file = new Lines(new File(tmpDir, "nei-machines.jsonl.gz"))) {
            JsonWriter w = file.j();
            for (Map.Entry<String, Integer> entry : list) {
                int idx = entry.getValue();
                NeiItems.Entry item = items.get(idx);
                w.beginObject();
                w.name("item").value(idx);
                String name = null;
                try {
                    name = item.stack.getDisplayName();
                } catch (Throwable t) {
                    warn("machine " + item.id + "@" + item.meta + " name: " + t);
                }
                w.name("name").value(name);
                if (GtReflect.MACHINE_ITEM.equals(item.id)) writeGtMachine(w, item);
                w.endObject();
                file.line();
            }
        }
    }

    private void writeGtMachine(JsonWriter w, NeiItems.Entry item) throws IOException {
        w.name("gtMte").value(item.meta);
        Object mte = GtReflect.metaTileEntity(item.meta);
        if (mte == null) return;
        Integer tier = GtReflect.tierOf(mte);
        if (tier != null) {
            w.name("tier").value(tier.intValue());
            w.name("voltage").value(GtReflect.voltageOf(tier));
        }
        Integer amps = GtReflect.ampsOf(mte);
        if (amps != null) w.name("amps").value(amps.intValue());
        w.name("kind").value(GtReflect.kindOf(mte));
    }

    private void writeManifest(int fluidLines, int oreLines, int recipeLines) throws IOException {
        Map<String, String> mods = new TreeMap<>();
        for (ModContainer mod : Loader.instance().getModList()) {
            mods.put(mod.getModId(), mod.getVersion() != null ? mod.getVersion() : "unknown");
        }
        ModContainer mc = Loader.instance().getMinecraftModContainer();
        String mcVersion = mc != null && mc.getVersion() != null ? mc.getVersion() : "unknown";
        try (Writer plain = new BufferedWriter(
            new OutputStreamWriter(new FileOutputStream(new File(tmpDir, "manifest.json")), StandardCharsets.UTF_8));
            JsonWriter w = new JsonWriter(plain)) {
            w.setIndent("  ");
            w.beginObject();
            w.name("format").value(NeiJson.FORMAT);
            w.name("dumpId").value(dumpId);
            w.name("dumpedAt").value(Instant.now().truncatedTo(ChronoUnit.SECONDS).toString());
            w.name("dumperVersion").value(Tags.VERSION);
            w.name("mcVersion").value(mcVersion);
            w.name("gtVersion");
            if (mods.containsKey("gregtech")) w.value(mods.get("gregtech"));
            else w.nullValue();
            w.name("mods").beginObject();
            for (Map.Entry<String, String> e : mods.entrySet()) w.name(e.getKey()).value(e.getValue());
            w.endObject();
            w.name("counts").beginObject();
            w.name("items").value(items.size());
            w.name("fluids").value(fluidLines);
            w.name("oreDict").value(oreLines);
            w.name("handlers").value(handlers.size());
            w.name("machines").value(machines.size());
            w.name("recipes").value(recipeLines);
            w.endObject();
            w.name("warnings").beginArray();
            for (String s : warnings) w.value(s);
            w.endArray();
            w.endObject();
            w.flush();
            plain.write('\n');
        }
    }

    // ---- shared helpers ----

    private int intern(ItemStack stack) {
        return items.intern(registryId(stack), stack);
    }

    private static String registryId(ItemStack stack) {
        String id = GameData.getItemRegistry().getNameForObject(stack.getItem());
        if (id == null) throw new IllegalArgumentException("item not in the item registry: " + stack);
        return id;
    }

    private long totalRecipes() {
        long n = 0;
        for (HandlerRef ref : handlers) n += ref.recipeTexts.size();
        return n;
    }

    private void warn(String message) {
        warningTotal++;
        LOG.warn(message);
        if (warnings.size() < MAX_WARNINGS) warnings.add(message);
    }

    private void chat(String message) {
        try {
            sender.addChatMessage(new ChatComponentText(message));
        } catch (Throwable t) {
            LOG.info(message); // chat is closed; the log is enough
        }
    }

    private void fail(Throwable t) {
        finish();
        LOG.error("NEI dump failed", t);
        chat("GTNH planner NEI dump FAILED: " + t);
    }

    private void finish() {
        FMLCommonHandler.instance().bus().unregister(this);
        if (!finishedRun) {
            finishedRun = true;
            if (onFinished != null) onFinished.run();
        }
    }

    /** The gzip'd JSON Lines stream of one dump file: write one JSON value per {@link #line()}. */
    private static final class Lines implements Closeable {

        private final Writer writer;
        private final JsonWriter json;

        Lines(File file) throws IOException {
            FileOutputStream fos = new FileOutputStream(file);
            writer = new BufferedWriter(
                new OutputStreamWriter(new GZIPOutputStream(fos, 1 << 16), StandardCharsets.UTF_8),
                1 << 16);
            json = new JsonWriter(writer);
        }

        /** The JSON writer: write exactly one value with it, then call {@link #line()}. */
        JsonWriter j() {
            return json;
        }

        /** Ends the current line. */
        void line() throws IOException {
            writer.write('\n');
        }

        /** Writes one already-serialised line and its newline. */
        void raw(String text) throws IOException {
            writer.write(text);
            line();
        }

        @Override
        public void close() throws IOException {
            json.close(); // closes the writer and the gzip stream with it
        }
    }
}
