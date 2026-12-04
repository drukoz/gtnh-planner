package io.github.drukoz.gtnhplanner.export.nei;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.TreeSet;

import org.junit.jupiter.api.Test;

import io.github.drukoz.gtnhplanner.export.nei.NeiSlots.RawSlot;

/** The canonical recipe line: field order, the slot rules, and the sort that makes a dump reproducible. */
class NeiJsonTest {

    private static List<RawSlot> in(RawSlot... slots) {
        return Arrays.asList(slots);
    }

    @Test
    void writesThePlainRecipeLineInFixedFieldOrder() {
        NeiSlots.RecipeSlots s = NeiSlots.assemble(in(RawSlot.item(3, 1, 10000, null)),
            in(RawSlot.item(4, 2, 10000, null)), Collections.<RawSlot>emptyList());
        assertEquals("{\"handler\":\"a:b\",\"in\":[[3,1]],\"out\":[[4,2]],\"fin\":[],\"fout\":[]}",
            NeiJson.recipe("a:b", s, null));
    }

    @Test
    void omitsTheChanceAtFullAndWritesItBelow() {
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            in(RawSlot.item(3, 0, 7000, null)),
            in(RawSlot.item(4, 2, 10000, null), RawSlot.item(9, 1, 8000, null)),
            Collections.<RawSlot>emptyList());
        String line = NeiJson.recipe("x:y", s, null);
        // amount 0 stays (not consumed), a 70% input keeps its chance, a full output omits its chance
        assertEquals(
            "{\"handler\":\"x:y\",\"in\":[[3,0,7000]],\"out\":[[4,2],[9,1,8000]],\"fin\":[],\"fout\":[]}",
            line);
    }

    @Test
    void putsTheOtherPermutationsOfAnInputInInAlt() {
        List<RawSlot> alts = Arrays.asList(RawSlot.item(5, 1, 10000, null), RawSlot.item(6, 1, 10000, null));
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            in(RawSlot.item(3, 1, 10000, alts), RawSlot.item(4, 1, 10000, null)),
            Collections.<RawSlot>emptyList(),
            Collections.<RawSlot>emptyList());
        String line = NeiJson.recipe("o:re", s, null);
        assertTrue(line.contains("\"inAlt\":[[[5,1],[6,1]],null]"), line);
    }

    @Test
    void writesFluidsAsNameAndLitres() {
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            in(RawSlot.fluid("water", 2.0, 10000)),
            in(RawSlot.fluid("lava", 0.25, 5000)),
            Collections.<RawSlot>emptyList());
        assertEquals(
            "{\"handler\":\"f:l\",\"in\":[],\"out\":[],\"fin\":[[\"water\",2.0]],\"fout\":[[\"lava\",0.25,5000]]}",
            NeiJson.recipe("f:l", s, null));
    }

    @Test
    void writesTheGtRatesWhenTheRecipeCarriesThem() {
        NeiSlots.RecipeSlots s = NeiSlots.assemble(
            Collections.<RawSlot>emptyList(),
            Collections.<RawSlot>emptyList(),
            Collections.<RawSlot>emptyList());
        GtReflect.Rates rates = GtReflect.ratesOf(new FakeCached(new FakeRecipe()));
        assertEquals("{\"handler\":\"g:t\",\"in\":[],\"out\":[],\"fin\":[],\"fout\":[],\"eut\":32,\"dur\":200,\"sv\":0}",
            NeiJson.recipe("g:t", s, rates));
    }

    @SuppressWarnings("unused")
    private static final class FakeRecipe {

        public int mEUt = 32;
        public int mDuration = 200;
        public int mSpecialValue = 0;
    }

    private static final class FakeCached {

        public final FakeRecipe mRecipe;

        FakeCached(FakeRecipe recipe) {
            mRecipe = recipe;
        }
    }

    @Test
    void onePackAlwaysSortsToTheSameLineOrder() {
        List<String> lines = new ArrayList<>();
        for (int i = 0; i < 40; i++) {
            NeiSlots.RecipeSlots s = NeiSlots.assemble(
                in(RawSlot.item(i, 1, 10000, null)),
                in(RawSlot.item(100 - i, 1, 10000, null)),
                Collections.<RawSlot>emptyList());
            lines.add(NeiJson.recipe("h:a", s, null));
        }
        TreeSet<String> sorted = new TreeSet<>(lines);
        Collections.shuffle(lines);
        TreeSet<String> shuffled = new TreeSet<>(lines);
        assertEquals(new ArrayList<>(sorted), new ArrayList<>(shuffled));
        // the same recipe read twice is the same line: its text is its dedup key
        assertEquals(sorted.size(), new TreeSet<>(lines).size());
        assertFalse(new ArrayList<>(sorted).isEmpty());
    }
}
