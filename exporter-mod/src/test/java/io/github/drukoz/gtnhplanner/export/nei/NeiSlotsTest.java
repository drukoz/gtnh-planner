package io.github.drukoz.gtnhplanner.export.nei;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Arrays;
import java.util.Collections;

import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraftforge.fluids.Fluid;
import net.minecraftforge.fluids.FluidContainerRegistry;
import net.minecraftforge.fluids.FluidRegistry;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.fluids.IFluidContainerItem;

import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

import io.github.drukoz.gtnhplanner.export.nei.NeiSlots.RawSlot;

/** The slot rules on fake stacks: fluid display items, filled and empty containers, permutations. */
class NeiSlotsTest {

    private static final Fluid TEST_LAVA = new Fluid("testlava");

    /** A NEI-style fluid display item: its fluid comes from the {@link IFluidContainerItem} interface. */
    private static final class DisplayItem extends Item implements IFluidContainerItem {

        @Override
        public FluidStack getFluid(ItemStack stack) {
            return new FluidStack(TEST_LAVA, 1500);
        }

        @Override
        public int getCapacity(ItemStack stack) {
            return 1500;
        }

        @Override
        public int fill(ItemStack stack, FluidStack resource, boolean doFill) {
            return 0;
        }

        @Override
        public FluidStack drain(ItemStack stack, int maxDrain, boolean doDrain) {
            return null;
        }
    }

    /** A plain bucket: the Forge container registry's empty container of the test fluid. */
    private static final class Bucket extends Item {}

    /** A filled container item of the registry (it carries its fluid through the registry, not the item). */
    private static final class LavaBucket extends Item {}

    /** The real GT fluid display class name; GtReflect-free fluid detection reads its damage and NBT. */
    private static final class PlainItem extends Item {}

    @BeforeAll
    static void registerFluids() throws Exception {
        // Forge's fluid registry reads Blocks.water in its static initialiser, and its container registry
        // Items.bucket: headless tests fill the game registries with the game's own bootstrap
        // (net.minecraft.init.Bootstrap.initialize, still SRG-named in mcp_stable-12)
        Class<?> bootstrap = Class.forName("net.minecraft.init.Bootstrap");
        java.lang.reflect.Method initialize = bootstrap.getDeclaredMethod("func_151353_a");
        initialize.setAccessible(true);
        initialize.invoke(null);
        FluidRegistry.registerFluid(TEST_LAVA);
        FluidRegistry.registerFluid(new Fluid("testgtfluid"));
        FluidContainerRegistry.registerFluidContainer(
            new FluidStack(TEST_LAVA, 1000),
            new ItemStack(new LavaBucket(), 1, 0),
            new ItemStack(new Bucket(), 1, 0));
    }

    @Test
    void readsTheFluidOfADisplayItemThroughTheContainerInterface() {
        NeiSlots.FluidRef fluid = NeiSlots.fluidOf(new ItemStack(new DisplayItem(), 1, 0));
        assertEquals("testlava", fluid.name);
        assertEquals(1.5, fluid.litres, 1e-9);
    }

    @Test
    void readsTheFluidOfAGtDisplayItemFromItsDamageAndNbt() {
        int id = FluidRegistry.getFluidID("testgtfluid");
        ItemStack display = new ItemStack(new gregtech.common.items.ItemFluidDisplay(), 1, id);
        NBTTagCompound nbt = new NBTTagCompound();
        nbt.setLong(NeiSlots.GT_DISPLAY_AMOUNT_NBT, 2500L);
        display.setTagCompound(nbt);
        NeiSlots.FluidRef fluid = NeiSlots.fluidOf(display);
        assertEquals("testgtfluid", fluid.name);
        assertEquals(2.5, fluid.litres, 1e-9);
    }

    @Test
    void readsTheFluidOfARegisteredFilledContainer() {
        NeiSlots.FluidRef fluid = NeiSlots.fluidOf(new ItemStack(new LavaBucket(), 1, 0));
        assertEquals("testlava", fluid.name);
        assertEquals(1.0, fluid.litres, 1e-9);
        assertNull(NeiSlots.fluidOf(new ItemStack(new Bucket(), 1, 0)));
    }

    @Test
    void anEmptyContainerKnowsTheFluidItFillsWith() {
        assertEquals("testlava", NeiSlots.containerFluidOf(new ItemStack(new Bucket(), 1, 0)));
        assertNull(NeiSlots.containerFluidOf(new ItemStack(new PlainItem(), 1, 0)));
        assertNull(NeiSlots.containerFluidOf(new ItemStack(new LavaBucket(), 1, 0)));
    }

    @Test
    void aFilledOutputContainerGoesToFoutAndItsBucketInputDropsOut() {
        // a filling recipe as NEI shows it: in = bucket, out = lava bucket
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            Arrays.asList(RawSlot.container(7, 1, 10000, "testlava")),
            Arrays.asList(RawSlot.fluid("testlava", 1.0, 10000)),
            Collections.<RawSlot>emptyList());
        assertTrue(s.in.isEmpty());
        assertEquals(1, s.fin.size()); // no item inputs left: the bucket of a filling recipe is not an ingredient
        assertEquals(1, s.fout.size());
        assertEquals("testlava", s.fout.get(0).fluid);
    }

    @Test
    void aBucketInputStaysWhenNoOutputFluidMatchesIt() {
        // a recipe that consumes the bucket itself keeps it: the rebase needs a matching output fluid
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            Arrays.asList(RawSlot.container(7, 1, 10000, "testlava")),
            Arrays.asList(RawSlot.item(9, 1, 10000, null)),
            Collections.<RawSlot>emptyList());
        assertEquals(1, s.in.size());
        assertEquals(7, s.in.get(0).item);
    }

    @Test
    void aFilledInputContainerGoesToFin() {
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            Arrays.asList(RawSlot.fluid("testlava", 1.0, 10000)),
            Arrays.asList(RawSlot.item(7, 1, 10000, null)),
            Collections.<RawSlot>emptyList());
        assertEquals(1, s.fin.size());
        assertEquals(1, s.out.size());
        assertEquals(7, s.out.get(0).item); // the emptied bucket stays an item output
    }

    @Test
    void otherStacksAreAppendedToTheOutputs() {
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            Collections.<RawSlot>emptyList(),
            Arrays.asList(RawSlot.item(1, 1, 10000, null)),
            Arrays.asList(RawSlot.item(2, 1, 10000, null)));
        assertEquals(2, s.out.size());
        assertEquals(2, s.out.get(1).item);
    }

}
