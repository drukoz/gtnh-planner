package io.github.drukoz.gtnhplanner.export.nei;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import net.minecraft.item.ItemStack;

/**
 * The items of one NEI dump. A variant's index is its line in {@code items.jsonl.gz} (nei-format.ts): the same
 * variant read a second time keeps its first index, so {@code i} is its line position and the items are in first-use
 * order — the order the handlers, sorted by id, first mention them.
 */
public final class NeiItems {

    /** An entry of the table: the variant, its registry name, damage and SNBT. */
    public static final class Entry {

        public final ItemStack stack;
        public final String id;
        public final int meta;
        public final String nbt; // SNBT or null

        Entry(ItemStack stack, String id, int meta, String nbt) {
            this.stack = stack;
            this.id = id;
            this.meta = meta;
            this.nbt = nbt;
        }
    }

    private final Map<String, Integer> byKey = new HashMap<>();
    private final List<Entry> entries = new ArrayList<>();

    /**
     * The index of this variant, adding a 1-count copy on first sight. The registry name is passed in (the dumper
     * reads it from the item registry), so keys are testable without one.
     */
    public int intern(String registryId, ItemStack s) {
        String key = keyOf(registryId, s);
        Integer known = byKey.get(key);
        if (known != null) return known;
        ItemStack copy = s.copy();
        copy.stackSize = 1;
        int index = entries.size();
        entries.add(new Entry(copy, registryId, s.getItemDamage(), nbtOf(s)));
        byKey.put(key, index);
        return index;
    }

    public int size() {
        return entries.size();
    }

    public Entry get(int i) {
        return entries.get(i);
    }

    /**
     * {@code id@damage}, plus {@code #SNBT} for a stack with NBT — the key rule of every export (the NBT is read
     * before the damage, whose read may add one).
     */
    public static String keyOf(String registryId, ItemStack s) {
        String nbt = nbtOf(s);
        return registryId + "@" + s.getItemDamage() + (nbt != null ? "#" + nbt : "");
    }

    /** The stack's NBT as SNBT, or {@code null}. */
    public static String nbtOf(ItemStack s) {
        return s.hasTagCompound() ? s.getTagCompound().toString() : null;
    }
}
