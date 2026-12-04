package io.github.drukoz.gtnhplanner.export.nei;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

import net.minecraft.item.ItemStack;
import net.minecraftforge.fluids.FluidContainerRegistry;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.fluids.IFluidContainerItem;

/**
 * The slot model of {@code nei-recipes.jsonl.gz} (nei-format.ts): an item slot is {@code [item, amount]} with a
 * third element for a chance on the 1/10000 scale, omitted at 10000; amount 0 = not consumed; a stack's other
 * permutations go to {@code inAlt}. Fluids are recognised where NEI shows them — a fluid display item (GT's, NEI's
 * own, any {@link IFluidContainerItem}) and a filled fluid container — and a filled output container moves its
 * matching empty-container input (the bucket of a filling recipe) out of the item slots.
 *
 * <p>
 * {@link #assemble} is pure: it takes {@link RawSlot}s, so the rules are testable without a game.
 */
public final class NeiSlots {

    /** 10000 = 100%: the chance a slot omits. */
    public static final int CHANCE_FULL = 10000;

    /** A stack as NEI shows it, before the slot rules: an item, a fluid, or an empty container. */
    public static final class RawSlot {

        public final Integer item; // interned item index, null for a fluid slot
        public final int amount;
        public final int chance;
        public final String fluid; // set for a fluid slot
        public final double litres;
        public final String containerFluid; // for an empty container item: the fluid it holds when filled
        public final List<RawSlot> alts; // input slot: the PositionedStack's other permutations

        private RawSlot(Integer item, int amount, int chance, String fluid, double litres, String containerFluid,
            List<RawSlot> alts) {
            this.item = item;
            this.amount = amount;
            this.chance = chance;
            this.fluid = fluid;
            this.litres = litres;
            this.containerFluid = containerFluid;
            this.alts = alts;
        }

        public static RawSlot item(int index, int amount, int chance, List<RawSlot> alts) {
            return new RawSlot(
                index,
                amount,
                chance,
                null,
                0,
                null,
                alts == null ? Collections.<RawSlot>emptyList() : alts);
        }

        public static RawSlot fluid(String name, double litres, int chance) {
            return new RawSlot(null, 0, chance, name, litres, null, Collections.<RawSlot>emptyList());
        }

        /** An item that is an empty container for this fluid (a bucket, a cell). */
        public static RawSlot container(int index, int amount, int chance, String containerFluid) {
            return new RawSlot(index, amount, chance, null, 0, containerFluid, Collections.<RawSlot>emptyList());
        }
    }

    /** An item slot: index, amount, chance. */
    public static final class ItemSlot {

        public final int item;
        public final int amount;
        public final int chance;

        ItemSlot(int item, int amount, int chance) {
            this.item = item;
            this.amount = amount;
            this.chance = chance;
        }
    }

    /** A fluid slot: fluid name, litres, chance. */
    public static final class FluidSlot {

        public final String fluid;
        public final double litres;
        public final int chance;

        FluidSlot(String fluid, double litres, int chance) {
            this.fluid = fluid;
            this.litres = litres;
            this.chance = chance;
        }
    }

    /** The slots of one recipe, after {@link #assemble}. */
    public static final class RecipeSlots {

        public final List<ItemSlot> in = new ArrayList<>();
        public final List<List<ItemSlot>> inAlt = new ArrayList<>(); // parallel to in, null = no alternatives
        public final List<ItemSlot> out = new ArrayList<>();
        public final List<FluidSlot> fin = new ArrayList<>();
        public final List<FluidSlot> fout = new ArrayList<>();

        public boolean hasInAlt() {
            for (List<ItemSlot> alt : inAlt) {
                if (alt != null) return true;
            }
            return false;
        }
    }

    /** A fluid a stack carries: its registry name and its amount in litres. */
    public static final class FluidRef {

        public final String name;
        public final double litres;

        FluidRef(String name, double litres) {
            this.name = name;
            this.litres = litres;
        }
    }

    /** NBT key of the fluid amount (mB) on GT's fluid display item. */
    static final String GT_DISPLAY_AMOUNT_NBT = "mFluidDisplayAmount";

    private NeiSlots() {}

    /**
     * The slot rules: fluid stacks go to {@code fin}/{@code fout}; a filling recipe as NEI shows it (an
     * empty-container input and a filled output container of that fluid) adds that fluid to {@code fin} -
     * the machine fills the bucket - and the bucket is no item slot; the filled container stays a fluid
     * output; the remaining stacks become item slots, an input's other permutations to {@code inAlt}.
     */
    public static RecipeSlots assemble(List<RawSlot> in, List<RawSlot> out, List<RawSlot> other) {
        RecipeSlots s = new RecipeSlots();
        for (RawSlot o : out) {
            if (o.fluid != null) s.fout.add(new FluidSlot(o.fluid, o.litres, o.chance));
            else s.out.add(new ItemSlot(o.item, o.amount, o.chance));
        }
        for (RawSlot o : other) {
            if (o.fluid != null) s.fout.add(new FluidSlot(o.fluid, o.litres, o.chance));
            else s.out.add(new ItemSlot(o.item, o.amount, o.chance));
        }
        for (RawSlot i : in) {
            if (i.fluid != null) {
                s.fin.add(new FluidSlot(i.fluid, i.litres, i.chance));
                continue;
            }
            if (i.containerFluid != null) {
                // a filling recipe as NEI shows it (bucket in, filled container out): the machine takes the
                // fluid, so the output container's fluid is an input fluid and the bucket is not an ingredient
                FluidSlot filled = findFluid(s.fout, i.containerFluid);
                if (filled != null) {
                    s.fin.add(new FluidSlot(filled.fluid, filled.litres * i.amount, filled.chance));
                    continue;
                }
            }
            s.in.add(new ItemSlot(i.item, i.amount, i.chance));
            s.inAlt.add(altSlots(i.alts));
        }
        return s;
    }

    private static List<ItemSlot> altSlots(List<RawSlot> alts) {
        if (alts.isEmpty()) return null;
        List<ItemSlot> out = new ArrayList<>(alts.size());
        for (RawSlot a : alts) {
            if (a.fluid != null || a.item == null) continue; // fluid alternatives are not item slots
            out.add(new ItemSlot(a.item, a.amount, CHANCE_FULL));
        }
        return out.isEmpty() ? null : out;
    }

    /** The first fluid slot of this fluid, or null. */
    private static FluidSlot findFluid(List<FluidSlot> slots, String fluid) {
        for (FluidSlot f : slots) {
            if (f.fluid.equals(fluid)) return f;
        }
        return null;
    }

    /**
     * The fluid a NEI stack shows, or {@code null}: an {@link IFluidContainerItem} (NEI's own fluid display item,
     * cells), GT's fluid display item (its damage is the Forge fluid id, its NBT the millibuckets), or a filled
     * fluid container of the Forge registry (a water bucket).
     */
    public static FluidRef fluidOf(ItemStack s) {
        if (s == null || s.getItem() == null) return null;
        if (s.getItem() instanceof IFluidContainerItem) {
            FluidStack fs = fluidOfContainerItem(s);
            if (fs != null && fs.getFluid() != null) return new FluidRef(fs.getFluid().getName(), fs.amount / 1000.0);
            return null;
        }
        if (isGtFluidDisplay(s)) return gtDisplayFluid(s);
        FluidStack filled = filledContainerFluid(s);
        if (filled != null && filled.getFluid() != null) return new FluidRef(filled.getFluid().getName(), filled.amount / 1000.0);
        return null;
    }

    private static FluidStack fluidOfContainerItem(ItemStack s) {
        try {
            return ((IFluidContainerItem) s.getItem()).getFluid(s);
        } catch (Throwable t) {
            return null; // a mod's container item that fails to name its fluid shows no fluid
        }
    }

    /** GT's fluid display item, named by its class, since the nei package links no GregTech class. */
    private static boolean isGtFluidDisplay(ItemStack s) {
        for (Class<?> c = s.getItem().getClass(); c != null; c = c.getSuperclass()) {
            if (c.getName().equals("gregtech.common.items.ItemFluidDisplay")) return true;
        }
        return false;
    }

    private static FluidRef gtDisplayFluid(ItemStack s) {
        net.minecraftforge.fluids.Fluid f = net.minecraftforge.fluids.FluidRegistry.getFluid(s.getItemDamage());
        if (f == null) return null;
        long mb = s.stackSize * 1000L;
        if (s.hasTagCompound() && s.getTagCompound().hasKey(GT_DISPLAY_AMOUNT_NBT)) {
            mb = s.getTagCompound().getLong(GT_DISPLAY_AMOUNT_NBT);
        }
        return new FluidRef(f.getName(), mb / 1000.0);
    }

    private static FluidStack filledContainerFluid(ItemStack s) {
        try {
            return FluidContainerRegistry.getFluidForFilledItem(s);
        } catch (Throwable t) {
            return null;
        }
    }

    /** The fluid this empty container item fills with (a bucket → water, lava, milk), or {@code null}. */
    public static String containerFluidOf(ItemStack s) {
        if (s == null || s.getItem() == null) return null;
        try {
            if (!FluidContainerRegistry.isContainer(s)) return null;
            for (FluidContainerRegistry.FluidContainerData data : FluidContainerRegistry
                .getRegisteredFluidContainerData()) {
                if (data.fluid == null || data.fluid.getFluid() == null) continue;
                if (data.emptyContainer != null && sameVariant(data.emptyContainer, s)) {
                    return data.fluid.getFluid().getName();
                }
            }
            return null;
        } catch (Throwable t) {
            return null;
        }
    }

    /** Same item and damage, ignoring NBT: how the Forge container registry matches its container items. */
    private static boolean sameVariant(ItemStack a, ItemStack b) {
        return a.getItem() == b.getItem() && a.getItemDamage() == b.getItemDamage();
    }
}
