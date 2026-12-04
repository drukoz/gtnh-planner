package io.github.drukoz.gtnhplanner.export.nei;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;

import org.junit.jupiter.api.Test;

/** The dump's item table: first-use indices and the key rules every export shares. */
class NeiItemsTest {

    @Test
    void indexesVariantsInFirstUseOrderAndKeepsTheirFirstIndex() {
        NeiItems items = new NeiItems();
        Item rod = new Item();
        int first = items.intern("t:rod", new ItemStack(rod, 4, 0));
        int second = items.intern("t:rod", new ItemStack(rod, 1, 3));
        assertEquals(0, first);
        assertEquals(1, second);
        // the same variant read again (any stack size) keeps its first index: items stay in first-use order
        assertEquals(1, items.intern("t:rod", new ItemStack(rod, 64, 3)));
        assertEquals(2, items.intern("t:plate", new ItemStack(new Item(), 1, 0)));
        assertEquals(3, items.size());
        assertEquals("t:rod", items.get(1).id);
        assertEquals(3, items.get(1).meta);
        assertEquals(1, items.get(1).stack.stackSize); // the table keeps a 1-count copy
    }

    @Test
    void keysAVariantByRegistryNameDamageAndSnbt() {
        ItemStack seed = new ItemStack(new Item(), 1, 3);
        NBTTagCompound nbt = new NBTTagCompound();
        nbt.setString("crop", "cropsnh:stickyCane");
        seed.setTagCompound(nbt);
        assertEquals("t:seed@3#{crop:\"cropsnh:stickyCane\",}", NeiItems.keyOf("t:seed", seed));
        assertEquals("t:stick@0", NeiItems.keyOf("t:stick", new ItemStack(new Item(), 1, 0)));
        assertEquals("{crop:\"cropsnh:stickyCane\",}", NeiItems.nbtOf(seed));
        assertNull(NeiItems.nbtOf(new ItemStack(new Item(), 1, 0)));
    }

    @Test
    void aStackWithNbtIsItsOwnVariant() {
        NeiItems items = new NeiItems();
        Item item = new Item();
        ItemStack plain = new ItemStack(item, 1, 2);
        ItemStack tagged = new ItemStack(item, 1, 2);
        tagged.setTagCompound(new NBTTagCompound());
        int a = items.intern("t:x", plain);
        int b = items.intern("t:x", tagged);
        assertEquals(0, a);
        assertEquals(1, b);
        assertEquals("{}", items.get(1).nbt);
    }
}
